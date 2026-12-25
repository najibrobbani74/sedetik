import type { Keypair } from '@stellar/stellar-sdk';
import type { Voucher } from './payer.ts';
import { approvalBytes, sign, verify, voucherBytes } from './signing.ts';

export interface TutorBookOptions {
  network: string;
  router: string;
  channel: string;
  /** Student's voucher key, read from the chain. */
  voucherKey: string;
  closeKey: Keypair;
}

/**
 * The tutor's own copy of what they earned. It checks every voucher itself and
 * refuses to approve a final amount below the best one it has seen, so a
 * dishonest server cannot make the tutor sign away money.
 */
export class TutorBook {
  readonly #options: TutorBookOptions;
  #best: Voucher | undefined;

  constructor(options: TutorBookOptions) { this.#options = options; }

  get earned(): bigint { return this.#best?.amount ?? 0n; }

  get best(): Voucher | undefined { return this.#best; }

  accept(voucher: Voucher): boolean {
    const { network, channel, voucherKey } = this.#options;
    if (!verify(voucherKey, voucherBytes(network, channel, voucher.amount), voucher.signature)) {
      return false;
    }
    if (!this.#best || voucher.amount > this.#best.amount) this.#best = voucher;
    return true;
  }

  /** Signature that lets the lesson close at `amount`, or null if it is too low. */
  approve(amount: bigint): string | null {
    if (!this.#best || amount < this.#best.amount) return null;
    const { closeKey, network, router, channel } = this.#options;
    return sign(closeKey, approvalBytes(network, router, channel, amount));
  }
}
