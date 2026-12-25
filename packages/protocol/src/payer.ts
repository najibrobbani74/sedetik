import type { Keypair } from '@stellar/stellar-sdk';
import { FRAMES_PER_SECOND } from './audio.ts';
import { sign, voucherBytes } from './signing.ts';

export interface Voucher { amount: bigint; signature: string }

export interface PayerOptions {
  network: string;
  channel: string;
  key: Keypair;
  rate: bigint;
  deposit: bigint;
  /** Highest amount this student already signed, from their own storage. */
  signed?: bigint;
}

/** Seconds the sender may run ahead of the clock, to absorb network jitter. */
const MAX_LEAD_SECONDS = 2;

/**
 * The student's side of the deal: one voucher per full second of tutor audio
 * that actually arrived. It trusts nobody: the amount comes from its own count
 * and its own clock, so a server that floods it with frames gains nothing.
 */
export class Payer {
  readonly #options: PayerOptions;
  readonly #base: bigint;
  #signed: bigint;
  #frames = 0;
  #startedAt: number | undefined;

  constructor(options: PayerOptions) {
    this.#options = options;
    this.#signed = options.signed ?? 0n;
    this.#base = this.#signed / options.rate;
  }

  get signed(): bigint { return this.#signed; }

  /** Voucher for the amount signed so far. Needed to open and close a lesson. */
  current(): Voucher { return this.#voucher(this.#signed); }

  /** Call for every tutor frame received. Returns a voucher when one is due. */
  onFrame(now: number): Voucher | null {
    this.#startedAt ??= now;
    this.#frames += 1;
    const heard = Math.floor(this.#frames / FRAMES_PER_SECOND);
    const elapsed = Math.floor((now - this.#startedAt) / 1000) + MAX_LEAD_SECONDS;
    const { rate, deposit } = this.#options;
    const seconds = this.#base + BigInt(Math.min(heard, elapsed));
    const max = deposit / rate;
    const amount = (seconds < max ? seconds : max) * rate;
    if (amount <= this.#signed) return null;
    this.#signed = amount;
    return this.#voucher(amount);
  }

  #voucher(amount: bigint): Voucher {
    const { key, network, channel } = this.#options;
    return { amount, signature: sign(key, voucherBytes(network, channel, amount)) };
  }
}
