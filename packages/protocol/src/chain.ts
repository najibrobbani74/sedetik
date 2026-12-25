import {
  Address, Contract, Keypair, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import { fromHex, toHex } from './signing.ts';

export interface ChainConfig { rpcUrl: string; network: string; router: string }
export interface Tutor { rate: bigint; closeKey: string }

export interface ChainLesson {
  channel: string;
  tutor: string;
  student: string;
  rate: bigint;
  deposit: bigint;
  withdrawn: bigint;
  voucherKey: string;
  closed: boolean;
  /** True once the student started a refund without the tutor. */
  refundStarted: boolean;
}

/** Signs a prepared transaction. Browsers can plug in a wallet here. */
export type Signer = { address: string; sign(transactionXdr: string): Promise<string> };

const address = (value: string) => Address.fromString(value).toScVal();
const bytes = (value: Uint8Array) => xdr.ScVal.scvBytes(value as Buffer);
const i128 = (value: bigint) => nativeToScVal(value, { type: 'i128' });

export function keypairSigner(key: Keypair, network: string): Signer {
  return {
    address: key.publicKey(),
    async sign(transactionXdr) {
      const tx = TransactionBuilder.fromXDR(transactionXdr, network);
      tx.sign(key);
      return tx.toXDR();
    },
  };
}

export class Chain {
  readonly config: ChainConfig;
  readonly #server: rpc.Server;

  constructor(config: ChainConfig) {
    this.config = config;
    this.#server = new rpc.Server(config.rpcUrl);
  }

  /** Testnet only: create an account with free XLM. */
  async fund(account: string): Promise<void> { await this.#server.requestAirdrop(account); }

  async exists(account: string): Promise<boolean> {
    return this.#server.getAccount(account).then(() => true, () => false);
  }

  async tutor(reader: string, tutor: string): Promise<Tutor> {
    const value = await this.#read(reader, this.config.router, 'tutor', address(tutor));
    return { rate: BigInt(value.rate), closeKey: toHex(value.close_key) };
  }

  /** Reads a lesson and fails unless our router opened it. */
  async lesson(reader: string, channel: string): Promise<ChainLesson> {
    const [lesson, deposit, withdrawn, instance] = await Promise.all([
      this.#read(reader, this.config.router, 'lesson', address(channel)),
      this.#read(reader, channel, 'deposited'),
      this.#read(reader, channel, 'withdrawn'),
      this.#instance(channel),
    ]);
    const voucherKey = instance.get('CommitmentKey') as Uint8Array | undefined;
    if (!voucherKey) throw new Error('channel has no voucher key');
    return {
      channel,
      tutor: lesson.tutor,
      student: lesson.student,
      rate: BigInt(lesson.rate),
      deposit: BigInt(deposit),
      withdrawn: BigInt(withdrawn),
      voucherKey: toHex(voucherKey),
      closed: lesson.closed,
      refundStarted: instance.has('CloseEffectiveAtLedger'),
    };
  }

  async setTutor(signer: Signer, rate: bigint, closeKey: string): Promise<string> {
    const args = [address(signer.address), i128(rate), bytes(fromHex(closeKey))];
    return (await this.#send(signer, 'set_tutor', args)).hash;
  }

  async open(
    signer: Signer, tutor: string, voucherKey: string, rate: bigint, deposit: bigint,
  ): Promise<{ channel: string; hash: string }> {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const { hash, value } = await this.#send(signer, 'open', [
      address(signer.address), address(tutor), bytes(fromHex(voucherKey)),
      i128(rate), i128(deposit), bytes(salt),
    ]);
    return { channel: value as string, hash };
  }

  async settle(signer: Signer, channel: string, amount: bigint, voucher: string): Promise<string> {
    const args = [address(channel), i128(amount), bytes(fromHex(voucher))];
    return (await this.#send(signer, 'settle', args)).hash;
  }

  async close(
    signer: Signer, channel: string, amount: bigint, voucher: string, approval: string,
  ): Promise<string> {
    const args = [
      address(channel), i128(amount), bytes(fromHex(voucher)), bytes(fromHex(approval)),
    ];
    return (await this.#send(signer, 'close', args)).hash;
  }

  async #instance(contract: string): Promise<Map<string, unknown>> {
    const { val } = await this.#server.getContractData(
      contract, xdr.ScVal.scvLedgerKeyContractInstance(),
    );
    const data = (val as any).contractData.val.instance.storage as xdr.ScMapEntry[];
    return new Map(data.map((entry) => {
      const key = scValToNative(entry.key as unknown as xdr.ScVal);
      return [String([key].flat()[0]), scValToNative(entry.val as unknown as xdr.ScVal)];
    }));
  }

  async #build(source: string, contract: string, method: string, args: xdr.ScVal[]) {
    const account = await this.#server.getAccount(source);
    return new TransactionBuilder(account, {
      fee: '1000000', networkPassphrase: this.config.network,
    }).addOperation(new Contract(contract).call(method, ...args)).setTimeout(60).build();
  }

  async #read(
    source: string, contract: string, method: string, ...args: xdr.ScVal[]
  ): Promise<any> {
    const result = await this.#server.simulateTransaction(
      await this.#build(source, contract, method, args),
    );
    if (rpc.Api.isSimulationError(result)) throw new Error(`${method}: ${result.error}`);
    return scValToNative(result.result!.retval);
  }

  async #send(signer: Signer, method: string, args: xdr.ScVal[]) {
    const built = await this.#build(signer.address, this.config.router, method, args);
    const prepared = await this.#server.prepareTransaction(built);
    const signed = await signer.sign(prepared.toXDR());
    const sent = await this.#server.sendTransaction(
      TransactionBuilder.fromXDR(signed, this.config.network),
    );
    if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
      throw new Error(`${method} was not accepted: ${sent.status}`);
    }
    const result = await this.#server.pollTransaction(sent.hash, {
      attempts: 60, sleepStrategy: () => 500,
    });
    if (result.status !== 'SUCCESS') throw new Error(`${method} ${result.status}: ${sent.hash}`);
    return { hash: sent.hash, value: result.returnValue && scValToNative(result.returnValue) };
  }
}
