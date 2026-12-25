// Runs two real lessons on testnet with the server, the bot tutor and a
// student, then checks every balance. Takes about a minute.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { StudentSession, publicHex, type Receipt } from '@sedetik/protocol';
import { Chain, keypairSigner } from '@sedetik/protocol/chain';
import { Asset, Horizon, Keypair, Networks } from '@stellar/stellar-sdk';
import { TutorBot } from '../apps/server/src/bot.ts';
import { LIMITS } from '../apps/server/src/lesson.ts';
import { stellarPayouts } from '../apps/server/src/payout.ts';
import { LessonServer } from '../apps/server/src/server.ts';
import { Store } from '../apps/server/src/store.ts';

const network = Networks.TESTNET;
const path = 'deployments/testnet.json';
const deployment = JSON.parse(await readFile(path, 'utf8'));
assert.equal(deployment.token, Asset.native().contractId(network));
const { router } = deployment as { router: string };
const chain = new Chain({ rpcUrl: 'https://soroban-testnet.stellar.org', network, router });
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
const RATE = 10_000n;
const DEPOSIT = RATE * 60n;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const [feePayer, closeKey] = [Keypair.random(), Keypair.random()];
const people = Array.from({ length: 4 }, () => Keypair.random()) as
  [Keypair, Keypair, Keypair, Keypair];
await Promise.all([feePayer, ...people].map((key) => chain.fund(key.publicKey())));

const store = new Store(':memory:');
const payouts = stellarPayouts(chain, feePayer);
const server = new LessonServer({
  network, router, store, payouts, limits: { ...LIMITS, reconnectMs: 2_000 },
});
const url = `ws://127.0.0.1:${await server.listen(0)}/ws`;
const recording = await readFile('apps/server/assets/demo-tutor.pcm');

const balance = async (key: Keypair) => {
  const { balances } = await horizon.loadAccount(key.publicKey());
  return BigInt(balances[0]!.balance.replace('.', ''));
};

async function lesson(
  name: string, tutor: Keypair, student: Keypair,
  talk: (session: StudentSession, bot: TutorBot) => Promise<void>,
) {
  const say = (text: string) => console.log(`[${name}] ${text}`);
  await chain.setTutor(keypairSigner(tutor, network), RATE, publicHex(closeKey));
  const bot = new TutorBot({
    url, network, router, tutor: tutor.publicKey(), closeKey, recording,
    voucherKey: async (channel) => (await payouts.lesson(channel)).voucherKey,
  });
  await bot.ready;
  const voucherKey = Keypair.random();
  const { channel, hash } = await chain.open(
    keypairSigner(student, network), tutor.publicKey(), publicHex(voucherKey), RATE, DEPOSIT);
  say(`opened ${channel}`);
  const before = await Promise.all([balance(tutor), balance(student)]);

  let live!: () => void;
  const started = new Promise<void>((resolve) => { live = resolve; });
  let session!: StudentSession;
  const receipt = await new Promise<Receipt>((resolve, reject) => {
    session = new StudentSession({
      url, network, channel, key: voucherKey, rate: RATE, deposit: DEPOSIT,
      onLive: (value) => { if (value) live(); },
      onReceipt: resolve,
      onError: (message) => reject(new Error(message)),
    }).connect();
    started.then(() => talk(session, bot)).catch(reject);
  });
  bot.stop();
  say(`${receipt.kind}: ${receipt.seconds}s, paid ${receipt.paid}, refund ${receipt.refund}, ${receipt.hash}`);
  assert.equal(BigInt(receipt.paid), session.signed);

  const paid = BigInt(receipt.paid);
  let change: bigint[] = [];
  for (let i = 0; i < 20 && change[0] !== paid; i++) {
    await sleep(500);
    const after = await Promise.all([balance(tutor), balance(student)]);
    change = after.map((value, index) => value - before[index]!);
  }
  assert.deepEqual(change, [paid, BigInt(receipt.refund)]);
  return { channel, open: hash, payout: receipt.hash, kind: receipt.kind, seconds: receipt.seconds };
}

const [normal, vanished] = await Promise.all([
  lesson('normal', people[0], people[1], async (session) => {
    await sleep(6_000);
    session.muteTutor(true);
    await sleep(500);
    const signed = session.signed;
    await sleep(4_000);
    assert.equal(session.signed, signed, 'money must stop while the tutor is muted');
    console.log(`[normal] muted for 4s, still ${signed}`);
    session.muteTutor(false);
    await sleep(3_000);
    assert.ok(session.signed > signed, 'money must continue after unmuting');
    session.leave();
  }),
  lesson('tutor gone', people[2], people[3], async (_, bot) => {
    await sleep(5_000);
    bot.stop();
  }),
]);
assert.equal(normal.kind, 'closed');
assert.equal(vanished.kind, 'settled');

await writeFile(path, `${JSON.stringify({ ...deployment, liveLessons: { normal, vanished } }, null, 2)}\n`);
await server.stop();
store.close();
console.log('both lessons paid exactly what was signed');
process.exit(0);
