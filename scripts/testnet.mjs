// Deploys a fresh router to testnet and runs a whole lesson against it with
// throwaway accounts. Exits non-zero if any balance or rejection is wrong.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import {
  Address, Asset, Contract, Keypair, Networks, Operation, TransactionBuilder,
  hash, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';

const network = Networks.TESTNET;
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const REFUND_WINDOW = 720;
const RATE = 10_000n; // 0.001 XLM per second
const DEPOSIT = 10_000_000n; // 1 XLM

const address = (value) => Address.fromString(value).toScVal();
const bytes = (value) => xdr.ScVal.scvBytes(value);
const i128 = (value) => nativeToScVal(value, { type: 'i128' });
const hex = (value) => Buffer.from(value).toString('hex');
const u32 = (value) => nativeToScVal(value, { type: 'u32' });

async function build(source, operation) {
  const account = await server.getAccount(source);
  return new TransactionBuilder(account, { fee: '1000000', networkPassphrase: network })
    .addOperation(operation).setTimeout(60).build();
}

async function send(label, signer, operation) {
  const started = performance.now();
  const tx = await server.prepareTransaction(await build(signer.publicKey(), operation));
  tx.sign(signer);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error(`${label}: ${JSON.stringify(sent.errorResult)}`);
  const result = await server.pollTransaction(sent.hash, { attempts: 40, sleepStrategy: () => 500 });
  if (result.status !== 'SUCCESS') throw new Error(`${label}: ${result.status} ${sent.hash}`);
  console.log(`${label.padEnd(22)} ${Math.round(performance.now() - started)}ms  ${sent.hash}`);
  return { hash: sent.hash, value: result.returnValue && scValToNative(result.returnValue) };
}

async function simulate(contract, method, ...args) {
  const tx = await build(reader.publicKey(), new Contract(contract).call(method, ...args));
  return server.simulateTransaction(tx);
}

async function read(contract, method, ...args) {
  const result = await simulate(contract, method, ...args);
  if (rpc.Api.isSimulationError(result)) throw new Error(`${method}: ${result.error}`);
  return scValToNative(result.result.retval);
}

const [deployer, tutor, student, stranger] = Array.from({ length: 4 }, () => Keypair.random());
const reader = deployer;
const voucherKey = Keypair.random();
const closeKey = Keypair.random();
await Promise.all([deployer, tutor, student, stranger].map((k) => server.requestAirdrop(k.publicKey())));

const token = Asset.native().contractId(network);
const routerWasm = await readFile('dist/sedetik_router.wasm');
const channelWasm = await readFile('vendor/one-way-channel/channel.wasm');
await Promise.all([
  send('upload channel', stranger, Operation.uploadContractWasm({ wasm: channelWasm })),
  send('upload router', deployer, Operation.uploadContractWasm({ wasm: routerWasm })),
]);
const deployed = await send('deploy router', deployer, Operation.createCustomContract({
  address: Address.fromString(deployer.publicKey()),
  wasmHash: hash(routerWasm),
  salt: crypto.randomBytes(32),
  constructorArgs: [address(token), bytes(hash(channelWasm)), u32(REFUND_WINDOW)],
}));
const router = deployed.value;
const call = (label, signer, method, ...args) =>
  send(label, signer, new Contract(router).call(method, ...args));

const registered = await call('set_tutor', tutor, 'set_tutor',
  address(tutor.publicKey()), i128(RATE), bytes(closeKey.rawPublicKey()));
const opened = await call('open', student, 'open',
  address(student.publicKey()), address(tutor.publicKey()), bytes(voucherKey.rawPublicKey()),
  i128(RATE), i128(DEPOSIT), bytes(crypto.randomBytes(32)));
const channel = opened.value;

const balance = (who) => read(token, 'balance', address(who));
const voucher = async (amount) =>
  bytes(voucherKey.sign(Buffer.from(await read(channel, 'prepare_commitment', i128(amount)))));
const approval = async (key, amount) =>
  bytes(key.sign(Buffer.from(await read(router, 'close_message', address(channel), i128(amount)))));

const tutorBefore = await balance(tutor.publicKey());
const studentBefore = await balance(student.publicKey());
assert.equal(await balance(channel), DEPOSIT);

// The student tries to close with the voucher for second 1. The same call with
// the tutor's approval must work, so the rejection is due to the approval alone.
const closeAtFirstSecond = async (approver) => simulate(router, 'close', address(channel),
  i128(RATE), await voucher(RATE), await approval(approver, RATE));
const [early, approved] = await Promise.all([voucherKey, closeKey].map(closeAtFirstSecond));
assert.ok(rpc.Api.isSimulationSuccess(approved), 'approved close must be accepted');
assert.ok(rpc.Api.isSimulationError(early), 'early close must be rejected');
console.log('early close            rejected');

// A stranger pays the network fee; the money still goes to the tutor.
const settled = await call('settle by stranger', stranger, 'settle',
  address(channel), i128(RATE * 120n), await voucher(RATE * 120n));
assert.equal(settled.value, RATE * 120n);
const total = RATE * 370n;
const closed = await call('close by stranger', stranger, 'close',
  address(channel), i128(total), await voucher(total), await approval(closeKey, total));
assert.equal(closed.value, total - RATE * 120n);

assert.equal(await balance(tutor.publicKey()) - tutorBefore, total);
assert.equal(await balance(student.publicKey()) - studentBefore, DEPOSIT - total);
assert.equal(await balance(channel), 0n);
assert.equal(await balance(router), 0n);
console.log(`tutor +${total}, student refund +${DEPOSIT - total}, nothing left behind`);

await mkdir('deployments', { recursive: true });
await writeFile('deployments/testnet.json', `${JSON.stringify({
  router, token, refundWindow: REFUND_WINDOW,
  routerWasm: hex(hash(routerWasm)), channelWasm: hex(hash(channelWasm)),
  exampleLesson: {
    channel, setTutor: registered.hash, open: opened.hash, settle: settled.hash, close: closed.hash,
  },
}, null, 2)}\n`);
console.log('router', router);
