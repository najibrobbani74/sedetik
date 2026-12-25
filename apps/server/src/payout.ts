import { keypairSigner, type Chain, type ChainLesson, type Tutor } from '@sedetik/protocol/chain';
import type { Keypair } from '@stellar/stellar-sdk';

/** What the server needs from Stellar. Tests replace it. */
export interface Payouts {
  lesson(channel: string): Promise<ChainLesson>;
  tutor(address: string): Promise<Tutor>;
  settle(channel: string, amount: bigint, voucher: string): Promise<string>;
  close(channel: string, amount: bigint, voucher: string, approval: string): Promise<string>;
}

/**
 * Submits payouts from an account that only pays network fees. Transactions go
 * one at a time because they share that account's sequence number.
 */
export function stellarPayouts(chain: Chain, feePayer: Keypair): Payouts {
  const signer = keypairSigner(feePayer, chain.config.network);
  const reader = feePayer.publicKey();
  let queue: Promise<unknown> = Promise.resolve();
  const next = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };
  return {
    lesson: (channel) => chain.lesson(reader, channel),
    tutor: (address) => chain.tutor(reader, address),
    settle: (...args) => next(() => chain.settle(signer, ...args)),
    close: (...args) => next(() => chain.close(signer, ...args)),
  };
}
