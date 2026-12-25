// Real sockets, real signatures and a real database. Only Stellar is replaced.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  FRAME_BYTES, StudentSession, TutorSession, approvalBytes, joinBytes, publicHex, sign, verify,
  voucherBytes, type EndReason, type Receipt, type ServerMessage,
} from '@sedetik/protocol';
import type { ChainLesson } from '@sedetik/protocol/chain';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { TutorBot } from '../src/bot.ts';
import { LIMITS, type Limits } from '../src/lesson.ts';
import type { Payouts } from '../src/payout.ts';
import { LessonServer } from '../src/server.ts';
import { Store } from '../src/store.ts';

const network = Networks.TESTNET;
const router = StrKey.encodeContract(Keypair.random().rawPublicKey() as Buffer);
const RATE = 1_000n;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string, ms = 8_000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await sleep(10)) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
  }
}

class World {
  readonly channel = StrKey.encodeContract(Keypair.random().rawPublicKey() as Buffer);
  readonly tutor = Keypair.random();
  readonly closeKey = Keypair.random();
  readonly voucherKey = Keypair.random();
  readonly payments: { kind: 'close' | 'settle'; amount: bigint }[] = [];
  readonly path = join(mkdtempSync(join(tmpdir(), 'sedetik-')), 'test.sqlite');
  readonly chainLesson: ChainLesson;
  /** Runs before each payout. Throw to make it fail. */
  beforePayout = () => {};
  loseReply = false;
  store = new Store(this.path);
  server!: LessonServer;
  bot: TutorBot | undefined;
  port = 0;
  readonly limits: Limits;

  constructor(limits: Partial<Limits> = {}, seconds = 100n) {
    this.limits = {
      ...LIMITS, answerMs: 3_000, reconnectMs: 2_500, unpaidMs: 600, approvalMs: 500, retryMs: 20,
      ...limits,
    };
    this.chainLesson = {
      channel: this.channel, tutor: this.tutor.publicKey(),
      student: Keypair.random().publicKey(), rate: RATE, deposit: RATE * seconds, withdrawn: 0n,
      voucherKey: publicHex(this.voucherKey), closed: false, refundStarted: false,
    };
  }

  /** Checks signatures the way the contracts do. */
  readonly payouts: Payouts = {
    lesson: async (channel) => {
      if (channel !== this.channel) throw new Error('unknown lesson');
      return this.chainLesson;
    },
    tutor: async () => ({ rate: RATE, closeKey: publicHex(this.closeKey) }),
    settle: async (channel, amount, voucher) => {
      this.beforePayout();
      assert.ok(verify(publicHex(this.voucherKey), voucherBytes(network, channel, amount), voucher));
      this.payments.push({ kind: 'settle', amount });
      return 'settle-hash';
    },
    close: async (channel, amount, voucher, approval) => {
      this.beforePayout();
      assert.ok(!this.chainLesson.closed, 'closed twice');
      assert.ok(verify(publicHex(this.voucherKey), voucherBytes(network, channel, amount), voucher));
      const message = approvalBytes(network, router, channel, amount);
      assert.ok(verify(publicHex(this.closeKey), message, approval));
      this.payments.push({ kind: 'close', amount });
      this.chainLesson.closed = true;
      if (this.loseReply) throw new Error('connection reset');
      return 'close-hash';
    },
  };

  get url() { return `ws://127.0.0.1:${this.port}/ws`; }

  async start(withBot = true): Promise<this> {
    const { store, payouts, limits } = this;
    this.server = new LessonServer({ network, router, store, payouts, limits });
    this.port = await this.server.listen(this.port);
    if (withBot) {
      this.bot = new TutorBot({
        url: this.url, network, router, tutor: this.tutor.publicKey(), closeKey: this.closeKey,
        recording: new Uint8Array(FRAME_BYTES * 10).fill(7),
        voucherKey: async () => publicHex(this.voucherKey),
      });
      await this.bot.ready;
    }
    return this;
  }

  student(signed = 0n) {
    const log = {
      frames: 0, live: false, reason: undefined as EndReason | undefined,
      receipt: undefined as Receipt | undefined, errors: [] as string[],
    };
    const session = new StudentSession({
      url: this.url, network, channel: this.channel, key: this.voucherKey, rate: RATE,
      deposit: this.chainLesson.deposit, signed,
      onAudio: () => { log.frames++; },
      onLive: (live) => { log.live = live; },
      onEnding: (reason) => { log.reason = reason; },
      onReceipt: (receipt) => { log.receipt = receipt; },
      onError: (message) => { log.errors.push(message); },
    }).connect();
    return { session, log };
  }

  /** A hand-driven socket, for clients that misbehave. */
  async raw() {
    const socket = new WebSocket(this.url);
    socket.binaryType = 'arraybuffer';
    const messages: ServerMessage[] = [];
    let frames = 0;
    socket.onmessage = ({ data }) => {
      if (typeof data === 'string') messages.push(JSON.parse(data));
      else frames++;
    };
    await until(() => messages.length > 0, 'challenge');
    const { nonce } = messages[0] as { nonce: string };
    return {
      socket, messages, nonce, frames: () => frames,
      send: (message: object) => socket.send(JSON.stringify(message)),
      has: (type: string) => messages.some((message) => message.type === type),
    };
  }

  voucher(amount: bigint) {
    const signature = sign(this.voucherKey, voucherBytes(network, this.channel, amount));
    return { amount: String(amount), signature };
  }

  async stop(...sessions: { stop(): void }[]) {
    for (const session of sessions) session.stop();
    this.bot?.stop();
    await this.server.stop();
    this.store.close();
  }
}

describe('lesson', { concurrency: 4 }, () => {
  test('pays for the seconds heard and closes with both signatures', async () => {
    const world = await new World().start();
    const { session, log } = world.student();
    await until(() => session.signed >= 3n * RATE, 'three seconds');
    session.leave();
    await until(() => !!log.receipt, 'receipt');
    const heard = BigInt(Math.floor(log.frames / 50)) * RATE;
    assert.deepEqual(world.payments, [{ kind: 'close', amount: heard }]);
    assert.equal(log.reason, 'student_left');
    assert.equal(log.receipt!.kind, 'closed');
    assert.equal(BigInt(log.receipt!.paid) + BigInt(log.receipt!.refund), 100n * RATE);
    await world.stop(session);
  });

  test('money stops while the tutor is muted and continues after', async () => {
    const world = await new World().start();
    const { session, log } = world.student();
    await until(() => session.signed >= RATE, 'first second');
    session.muteTutor(true);
    await sleep(300);
    const [signed, frames] = [session.signed, log.frames];
    await sleep(1_500);
    assert.equal(session.signed, signed);
    assert.equal(log.frames, frames);
    assert.ok(log.live, 'the lesson itself stays open');
    session.muteTutor(false);
    await until(() => session.signed >= signed + RATE, 'payment to continue');
    await world.stop(session);
  });

  test('a student who stops paying hears three seconds and no more', async () => {
    const world = await new World().start();
    const raw = await world.raw();
    raw.send({
      type: 'join_student', channel: world.channel,
      signature: sign(world.voucherKey, joinBytes(raw.nonce)), voucher: world.voucher(0n),
    });
    await until(() => raw.has('receipt'), 'the lesson to end');
    assert.equal(raw.frames(), 150);
    const ending = raw.messages.find((m) => m.type === 'ending');
    assert.equal(ending?.reason, 'payment_stopped');
    assert.deepEqual(world.payments, [{ kind: 'close', amount: 0n }]);
    await world.stop();
    raw.socket.close();
  });

  test('ends by itself when the deposit is used up', async () => {
    const world = await new World({}, 2n).start();
    const { session, log } = world.student();
    await until(() => !!log.receipt, 'receipt');
    assert.equal(log.reason, 'deposit_used');
    assert.equal(log.frames, 100);
    assert.deepEqual(world.payments, [{ kind: 'close', amount: 2n * RATE }]);
    await world.stop(session);
  });

  test('a tutor who disappears is still paid', async () => {
    const world = await new World({ reconnectMs: 400 }).start();
    const { session, log } = world.student();
    await until(() => session.signed >= RATE, 'first second');
    world.bot!.stop();
    await until(() => !!log.receipt, 'receipt');
    assert.equal(log.reason, 'disconnected');
    assert.equal(log.receipt!.kind, 'settled');
    assert.deepEqual(world.payments, [{ kind: 'settle', amount: session.signed }]);
    await world.stop(session);
  });

  test('nothing is charged when the tutor never answers', async () => {
    const world = await new World({ answerMs: 300 }).start(false);
    const { session, log } = world.student();
    await until(() => !!log.receipt, 'receipt');
    assert.equal(log.receipt!.kind, 'unused');
    assert.deepEqual(world.payments, []);
    await world.stop(session);
  });

  test('a student can reconnect without paying twice', async () => {
    const world = await new World().start();
    const { session, log } = world.student();
    await until(() => session.signed >= RATE, 'first second');
    session.dropConnection();
    await until(() => session.signed >= 3n * RATE, 'payment after reconnecting');
    session.leave();
    await until(() => !!log.receipt, 'receipt');
    assert.deepEqual(world.payments, [{ kind: 'close', amount: session.signed }]);
    assert.ok(BigInt(log.frames) >= (session.signed / RATE) * 50n, 'paid only for audio heard');
    await world.stop(session);
  });

  test('reconnecting for free audio is limited', async () => {
    const world = await new World({ reconnects: 1 }).start();
    const { session, log } = world.student();
    for (let i = 0; i < 2; i++) {
      await until(() => log.live, 'live');
      session.dropConnection();
      log.live = false;
    }
    await until(() => world.payments.length > 0 || log.reason !== undefined, 'the lesson to end');
    await world.stop(session);
  });

  test('a lesson survives a server restart', async () => {
    const world = await new World({ answerMs: 6_000 }).start();
    const { session, log } = world.student();
    await until(() => session.signed >= RATE, 'first second');
    const before = session.signed;
    await world.server.stop();
    world.store.close();
    world.store = new Store(world.path);
    await world.start(false);
    await until(() => session.signed >= before + RATE, 'payment after the restart');
    session.leave();
    await until(() => !!log.receipt, 'receipt');
    assert.deepEqual(world.payments, [{ kind: 'close', amount: session.signed }]);
    await world.stop(session);
  });

  test('a payout that failed is retried, also after a restart', async () => {
    const world = await new World().start();
    world.beforePayout = () => { throw new Error('network down'); };
    const { session, log } = world.student();
    await until(() => session.signed >= RATE, 'first second');
    session.leave();
    await until(() => !!log.receipt, 'receipt');
    assert.equal(log.receipt!.kind, 'failed');
    await world.server.stop();
    world.beforePayout = () => {};
    await world.start(false);
    await until(() => world.payments.length > 0, 'the payout');
    assert.deepEqual(world.payments, [{ kind: 'close', amount: session.signed }]);
    await until(() => world.store.unfinished().length === 0, 'the record');
    await world.stop(session);
  });

  test('audio and payments stop the moment a lesson ends', async () => {
    const world = await new World({ approvalMs: 1_500 }).start(false);
    const { session, log } = world.student();
    await until(() => world.store.unfinished().length === 1, 'lesson');
    // A tutor who keeps talking and never approves.
    const raw = await world.raw();
    raw.send({
      type: 'join_tutor', channel: world.channel,
      signature: sign(world.closeKey, joinBytes(raw.nonce)),
    });
    const talking = setInterval(() => raw.socket.send(new Uint8Array(FRAME_BYTES)), 20);
    await until(() => session.signed >= RATE, 'first second');
    session.leave();
    await until(() => log.reason !== undefined, 'ending');
    const { frames } = log;
    await until(() => !!log.receipt, 'receipt');
    clearInterval(talking);
    raw.socket.close();
    assert.equal(log.frames, frames);
    assert.deepEqual(world.payments, [{ kind: 'settle', amount: session.signed }]);
    await world.stop(session);
  });

  test('if closing is impossible the tutor is still paid', async () => {
    const world = await new World().start();
    world.payouts.close = async () => { throw new Error('key was replaced'); };
    const { session, log } = world.student();
    await until(() => session.signed >= RATE, 'first second');
    session.leave();
    await until(() => !!log.receipt, 'receipt');
    assert.equal(log.receipt!.kind, 'settled');
    assert.deepEqual(world.payments, [{ kind: 'settle', amount: session.signed }]);
    await world.stop(session);
  });

  test('a lost reply does not turn a paid lesson into a failed one', async () => {
    const world = await new World().start();
    world.loseReply = true;
    const { session, log } = world.student();
    await until(() => session.signed >= RATE, 'first second');
    session.leave();
    await until(() => !!log.receipt, 'receipt');
    assert.equal(log.receipt!.kind, 'closed');
    assert.equal(world.payments.length, 1);
    await world.stop(session);
  });

  test('strangers, bad vouchers and finished lessons are refused', async () => {
    const world = await new World().start(false);
    const attempt = async (build: (nonce: string) => object) => {
      const raw = await world.raw();
      raw.send(build(raw.nonce));
      await until(() => raw.has('error'), 'refusal');
      raw.socket.close();
      return (raw.messages.find((m) => m.type === 'error') as { message: string }).message;
    };
    const stranger = Keypair.random();
    const { channel, voucherKey } = world;
    const student = (key: Keypair, voucher = world.voucher(0n)) => (nonce: string) =>
      ({ type: 'join_student', channel, signature: sign(key, joinBytes(nonce)), voucher });
    const tutor = world.tutor.publicKey();

    assert.equal(await attempt(student(stranger)), 'Wrong key.');
    assert.equal(await attempt((nonce) =>
      ({ type: 'wait_tutor', tutor, signature: sign(stranger, joinBytes(nonce)) })), 'Wrong key.');
    // A signature for another connection cannot be replayed.
    assert.equal(await attempt(() => student(voucherKey)('old nonce')), 'Wrong key.');
    assert.equal(
      await attempt(student(voucherKey, { ...world.voucher(0n), amount: '5000' })),
      'Invalid voucher.');
    assert.equal(await attempt((nonce) =>
      ({ type: 'join_tutor', channel, signature: sign(stranger, joinBytes(nonce)) })), 'Wrong key.');
    assert.equal(await attempt(() => ({ type: 'voucher' })), 'Join first.');
    await world.stop();

    const over = new World();
    over.chainLesson.refundStarted = true;
    await over.start(false);
    const { session, log } = over.student();
    await until(() => log.errors.length > 0, 'refusal');
    assert.equal(log.errors[0], 'This lesson is over.');
    await over.stop(session);
  });

  test('the tutor refuses to sign less than they earned', async () => {
    const world = await new World().start(false);
    const amounts: bigint[] = [];
    const tutor = new TutorSession({
      url: world.url, network, router, channel: world.channel,
      voucherKey: publicHex(world.voucherKey), closeKey: world.closeKey,
      onAmount: (amount) => amounts.push(amount),
    });
    tutor.book.accept({ ...world.voucher(9n * RATE), amount: 9n * RATE });
    const { session, log } = world.student();
    await until(() => log.errors.length === 0 && world.store.unfinished().length === 1, 'lesson');
    tutor.connect();
    await until(() => log.live, 'live');
    session.leave();
    await until(() => !!log.receipt, 'receipt');
    assert.equal(log.receipt!.kind, 'unused', 'the server claimed 0, so no approval');
    await world.stop(session, tutor);
  });
});
