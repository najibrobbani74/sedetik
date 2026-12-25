import {
  approvalBytes, verify, voucherBytes, type ClientMessage, type EndReason, type Receipt,
  type ServerMessage, type WireVoucher,
} from '@sedetik/protocol';
import { Meter } from './meter.ts';
import type { Payouts } from './payout.ts';
import type { LessonRow, Store } from './store.ts';

export interface Peer {
  send(message: ServerMessage): void;
  /** Returns false if the connection is too slow and the frame was not sent. */
  sendAudio(frame: Uint8Array): boolean;
  close(): void;
}

export type Role = 'student' | 'tutor';

export interface Limits {
  /** How long to wait for a tutor who has not joined yet. */
  answerMs: number;
  /** How long to wait for someone who lost the connection. */
  reconnectMs: number;
  /** How long an unpaid lesson stays open, without audio. */
  unpaidMs: number;
  /** How long the tutor's device has to approve the final amount. */
  approvalMs: number;
  /** Must stay well below the router's refund window (720 ledgers). */
  lessonMs: number;
  /** Reconnecting forgives unpaid seconds, so it cannot be unlimited. */
  reconnects: number;
  retryMs: number;
}

export const LIMITS: Limits = {
  answerMs: 60_000, reconnectMs: 20_000, unpaidMs: 10_000, approvalMs: 8_000,
  lessonMs: 30 * 60_000, reconnects: 10, retryMs: 3_000,
};

export interface LessonContext {
  network: string;
  router: string;
  store: Store;
  payouts: Payouts;
  limits: Limits;
}

const PAYOUT_ATTEMPTS = 3;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One lesson between two people: relays audio while paid, then pays out once. */
export class Lesson {
  readonly #context: LessonContext;
  readonly #row: LessonRow;
  readonly #meter: Meter;
  readonly #peers: Partial<Record<Role, Peer>> = {};
  #approved: (() => void) | undefined;
  #closeKey: string | undefined;
  #wasLive = false;
  #live = false;
  #absentSince = Date.now();
  #blockedSince: number | undefined;
  #reconnects = 0;
  /** Resolves when the payout is finished, whatever the result. */
  readonly finished: Promise<Receipt>;
  #finish!: (receipt: Receipt) => void;

  constructor(context: LessonContext, row: LessonRow) {
    this.#context = context;
    this.#row = row;
    this.#meter = new Meter(row.rate, row.deposit, row.paid);
    this.finished = new Promise((resolve) => { this.#finish = resolve; });
  }

  get tutor(): string { return this.#row.tutor; }
  get student(): string { return this.#row.student; }
  get voucherKey(): string { return this.#row.voucherKey; }
  get channel(): string { return this.#row.channel; }
  get ended(): boolean { return this.#row.reason !== null; }
  get needsTutor(): boolean { return !this.ended && !this.#peers.tutor; }

  /** `closeKey` is the tutor's key on chain, already proven by this peer. */
  joinTutor(peer: Peer, closeKey: string): void {
    this.#closeKey = closeKey;
    this.#join('tutor', peer);
  }

  joinStudent(peer: Peer): void { this.#join('student', peer); }

  #join(role: Role, peer: Peer): void {
    if (this.ended) return peer.send({ type: 'error', message: 'This lesson is ending.' });
    const previous = this.#peers[role];
    this.#peers[role] = peer;
    previous?.close();
    if (role === 'student' && this.#wasLive) {
      this.#reconnects += 1;
      if (this.#reconnects > this.#context.limits.reconnects) return this.end('disconnected');
      this.#meter.reconnect();
      this.#blockedSince = undefined;
    }
    const { channel, tutor, student, rate, deposit, voucherKey } = this.#row;
    peer.send({
      type: 'lesson',
      lesson: {
        channel, tutor, student, voucherKey, rate: String(rate), deposit: String(deposit),
      },
      voucher: this.#voucher(),
    });
    this.#update();
  }

  leave(role: Role, peer: Peer): void {
    if (this.#peers[role] !== peer) return;
    delete this.#peers[role];
    this.#absentSince = Date.now();
    this.#update();
  }

  message(role: Role, message: ClientMessage): void {
    if (message.type === 'approval' && role === 'tutor') return this.#approve(message);
    if (this.ended) return;
    if (message.type === 'leave') return this.end(role === 'student' ? 'student_left' : 'tutor_left');
    if (role !== 'student') return;
    if (message.type === 'voucher') this.pay(message);
    else if (message.type === 'mute_tutor') {
      this.#peers.tutor?.send({ type: 'mute_tutor', muted: message.muted === true });
    }
  }

  /** Returns false when the signature is wrong. An old voucher is just ignored. */
  pay(wire: WireVoucher): boolean {
    const { network } = this.#context;
    const amount = BigInt(wire.amount);
    const bytes = voucherBytes(network, this.channel, amount);
    if (!verify(this.voucherKey, bytes, wire.signature)) return false;
    if (amount === 0n && !this.#row.voucher) this.#row.voucher = wire.signature;
    if (this.#meter.accept(amount)) {
      this.#row.paid = amount;
      this.#row.voucher = wire.signature;
      this.#blockedSince = undefined;
      this.#peers.tutor?.send({ type: 'voucher', ...this.#voucher() });
    }
    this.#save();
    this.#update();
    if (this.#meter.exhausted) this.end('deposit_used');
    return true;
  }

  audio(role: Role, frame: Uint8Array): void {
    if (!this.#live) return;
    if (role === 'student') {
      if (!this.#meter.blocked) this.#peers.tutor?.sendAudio(frame);
      return;
    }
    const now = Date.now();
    if (this.#meter.blocked) {
      this.#blockedSince ??= now;
    } else if (this.#meter.deliver(now) && !this.#peers.student!.sendAudio(frame)) {
      // The student's connection is stuck. Dropping it resets both counts.
      this.#peers.student!.close();
    }
  }

  tick(now: number): void {
    if (this.ended) return;
    const { limits } = this.#context;
    const patience = this.#wasLive ? limits.reconnectMs : limits.answerMs;
    if (!this.#live && now - this.#absentSince > patience) this.end('disconnected');
    else if (this.#blockedSince && now - this.#blockedSince > limits.unpaidMs) {
      this.end('payment_stopped');
    } else if (now - this.#row.startedAt > limits.lessonMs) this.end('time_limit');
  }

  end(reason: EndReason): void {
    if (this.ended) return;
    this.#row.reason = reason;
    this.#save();
    this.#update();
    void this.payout();
  }

  /** Pays the tutor, and refunds the student too if the tutor approves. */
  async payout(): Promise<void> {
    const row = this.#row;
    const { limits, payouts } = this.#context;
    if (!row.approval && this.#peers.tutor) {
      const approved = new Promise<void>((resolve) => { this.#approved = resolve; });
      this.#broadcast({ type: 'ending', reason: row.reason!, voucher: this.#voucher() });
      await Promise.race([approved, sleep(limits.approvalMs)]);
    } else {
      this.#broadcast({ type: 'ending', reason: row.reason!, voucher: this.#voucher() });
    }

    let receipt = this.#receipt('failed', null);
    if (!row.approval && row.paid === 0n) receipt = this.#receipt('unused', null);
    else {
      for (let attempt = 1; attempt <= PAYOUT_ATTEMPTS && receipt.kind === 'failed'; attempt++) {
        // If closing keeps failing, for example because the tutor replaced
        // their key, at least pay the tutor with the voucher alone.
        const close = row.approval && (attempt < PAYOUT_ATTEMPTS || row.paid === 0n);
        try {
          receipt = close
            ? this.#receipt('closed',
              await payouts.close(row.channel, row.paid, row.voucher, row.approval!))
            : this.#receipt('settled', await payouts.settle(row.channel, row.paid, row.voucher));
        } catch (error) {
          // A lost reply can hide a successful close, so ask the chain first.
          const closed = await payouts.lesson(row.channel).then((l) => l.closed, () => false);
          if (closed) receipt = this.#receipt('closed', null);
          else {
            console.error(`payout ${row.channel} attempt ${attempt}:`, error);
            if (attempt < PAYOUT_ATTEMPTS) await sleep(limits.retryMs);
          }
        }
      }
    }
    row.receipt = receipt;
    this.#save();
    this.#broadcast({ type: 'receipt', receipt });
    this.#finish(receipt);
  }

  #approve(message: { amount: string; signature: string }): void {
    if (!this.ended || !this.#closeKey || BigInt(message.amount) !== this.#row.paid) return;
    const { network, router } = this.#context;
    const bytes = approvalBytes(network, router, this.channel, this.#row.paid);
    if (!verify(this.#closeKey, bytes, message.signature)) return;
    this.#row.approval = message.signature;
    this.#save();
    this.#approved?.();
  }

  #receipt(kind: Receipt['kind'], hash: string | null): Receipt {
    const { paid, deposit } = this.#row;
    return {
      kind, hash, paid: String(paid), refund: String(kind === 'closed' ? deposit - paid : 0n),
      seconds: this.#meter.paidSeconds,
    };
  }

  #voucher(): WireVoucher {
    return { amount: String(this.#row.paid), signature: this.#row.voucher };
  }

  #update(): void {
    const live = !this.ended && !!this.#peers.student && !!this.#peers.tutor;
    if (live === this.#live) return;
    this.#live = live;
    this.#wasLive ||= live;
    this.#broadcast({ type: 'live', live });
  }

  #broadcast(message: ServerMessage): void {
    this.#peers.student?.send(message);
    this.#peers.tutor?.send(message);
  }

  #save(): void { this.#context.store.save(this.#row); }
}
