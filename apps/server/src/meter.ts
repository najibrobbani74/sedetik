import { FRAMES_PER_SECOND } from '@sedetik/protocol';

/** Seconds of tutor audio a student may receive before paying for them. */
export const CREDIT_SECONDS = 3;

/** Counts delivered audio against signed vouchers. Holds no timers or sockets. */
export class Meter {
  readonly rate: bigint;
  readonly maxSeconds: number;
  #paid: bigint;
  #delivered: number;
  #tokens = FRAMES_PER_SECOND;
  #refilledAt: number | undefined;

  constructor(rate: bigint, deposit: bigint, paid = 0n) {
    this.rate = rate;
    this.maxSeconds = Number(deposit / rate);
    this.#paid = paid;
    this.#delivered = this.paidSeconds * FRAMES_PER_SECOND;
  }

  get paid(): bigint { return this.#paid; }
  get paidSeconds(): number { return Number(this.#paid / this.rate); }
  get exhausted(): boolean { return this.paidSeconds >= this.maxSeconds; }

  /** True when the student has to pay before hearing more. */
  get blocked(): boolean {
    const allowed = Math.min(this.paidSeconds + CREDIT_SECONDS, this.maxSeconds);
    return this.#delivered >= allowed * FRAMES_PER_SECOND;
  }

  /** Counts one frame if it may be delivered. Drops audio sent faster than real time. */
  deliver(now: number): boolean {
    const elapsed = now - (this.#refilledAt ?? now);
    this.#refilledAt = now;
    this.#tokens = Math.min(
      FRAMES_PER_SECOND, this.#tokens + (elapsed * FRAMES_PER_SECOND) / 1000);
    if (this.blocked || this.#tokens < 1) return false;
    this.#tokens -= 1;
    this.#delivered += 1;
    return true;
  }

  /** Records a voucher whose signature was already checked. */
  accept(amount: bigint): boolean {
    if (amount <= this.#paid || amount % this.rate !== 0n) return false;
    if (amount > BigInt(this.maxSeconds) * this.rate) return false;
    this.#paid = amount;
    return true;
  }

  /** Frames in flight were lost with the connection, so count from what was paid. */
  reconnect(): void { this.#delivered = this.paidSeconds * FRAMES_PER_SECOND; }
}
