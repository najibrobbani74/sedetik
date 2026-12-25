import {
  FRAME_BYTES, FRAMES_PER_SECOND, TutorLobby, TutorSession, type Receipt,
} from '@sedetik/protocol';
import type { Keypair } from '@stellar/stellar-sdk';

export interface BotOptions {
  url: string;
  network: string;
  router: string;
  /** The tutor's Stellar address. */
  tutor: string;
  closeKey: Keypair;
  /** PCM16 mono at 16 kHz, played in a loop. */
  recording: Uint8Array;
  /** Reads the student's voucher key from the chain, not from the server. */
  voucherKey(channel: string): Promise<string>;
  onReceipt?(channel: string, receipt: Receipt): void;
}

/**
 * A demo tutor that plays a recording. It uses the same client as a person, so
 * it earns, goes silent and signs the closing amount in exactly the same way.
 */
export class TutorBot {
  readonly #options: BotOptions;
  readonly #lobby: TutorLobby;
  readonly #sessions = new Map<string, () => void>();
  readonly ready: Promise<void>;

  constructor(options: BotOptions) {
    if (options.recording.length < FRAME_BYTES) throw new Error('recording is too short');
    this.#options = options;
    const { url, tutor, closeKey } = options;
    let waiting!: () => void;
    this.ready = new Promise((resolve) => { waiting = resolve; });
    this.#lobby = new TutorLobby({
      url, tutor, closeKey,
      onWaiting: waiting,
      onIncoming: (channel) => {
        this.#answer(channel).catch((error) => {
          this.#sessions.delete(channel);
          console.error('bot:', error);
        });
      },
    }).connect();
  }

  stop(): void {
    this.#lobby.stop();
    for (const hangUp of this.#sessions.values()) hangUp();
  }

  async #answer(channel: string): Promise<void> {
    if (this.#sessions.has(channel)) return;
    this.#sessions.set(channel, () => {});
    const { recording, url, network, router, closeKey } = this.#options;
    const voucherKey = await this.#options.voucherKey(channel);
    let live = false;
    let muted = false;
    const hangUp = () => {
      clearInterval(timer);
      session.stop();
      this.#sessions.delete(channel);
    };
    const session = new TutorSession({
      url, network, router, channel, voucherKey, closeKey,
      onLive: (value) => { live = value; },
      onMute: (value) => { muted = value; },
      onReceipt: (receipt) => {
        hangUp();
        this.#options.onReceipt?.(channel, receipt);
      },
      onError: hangUp,
    });

    const frames = Math.floor(recording.length / FRAME_BYTES);
    let next = 0;
    let due = performance.now();
    // Timers drift, so send however many frames the clock says are due.
    const timer = setInterval(() => {
      const now = performance.now();
      if (!live || muted) {
        due = now;
        return;
      }
      for (; due <= now; due += 1000 / FRAMES_PER_SECOND) {
        const start = (next++ % frames) * FRAME_BYTES;
        session.sendAudio(recording.subarray(start, start + FRAME_BYTES));
      }
    }, 20);
    this.#sessions.set(channel, hangUp);
    session.connect();
  }
}
