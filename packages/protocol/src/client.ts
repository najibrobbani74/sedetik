import type { Keypair } from '@stellar/stellar-sdk';
import { FRAME_BYTES } from './audio.ts';
import type { ClientMessage, EndReason, Receipt, ServerMessage, WireVoucher } from './messages.ts';
import { Payer, type PayerOptions, type Voucher } from './payer.ts';
import { joinBytes, sign } from './signing.ts';
import { TutorBook, type TutorBookOptions } from './tutor-book.ts';

export interface SessionEvents {
  onAudio?(frame: Uint8Array): void;
  /** Whether audio is flowing right now. */
  onLive?(live: boolean): void;
  /** Total signed (student) or earned (tutor) so far. */
  onAmount?(amount: bigint): void;
  onEnding?(reason: EndReason): void;
  onReceipt?(receipt: Receipt): void;
  onError?(message: string): void;
}

const toWire = ({ amount, signature }: Voucher): WireVoucher =>
  ({ amount: amount.toString(), signature });
const fromWire = ({ amount, signature }: WireVoucher): Voucher =>
  ({ amount: BigInt(amount), signature });

/** A socket that signs in, reconnects on its own, and stops when told to. */
abstract class Session {
  readonly #url: string;
  #socket: WebSocket | undefined;
  #stopped = false;
  #retry: ReturnType<typeof setTimeout> | undefined;

  constructor(url: string) { this.#url = url; }

  protected abstract join(nonce: string): ClientMessage;
  protected abstract handle(message: ServerMessage): void;
  protected audio(_frame: Uint8Array): void {}

  connect(): this {
    const socket = new WebSocket(this.#url);
    socket.binaryType = 'arraybuffer';
    this.#socket = socket;
    socket.onmessage = ({ data }) => {
      if (typeof data !== 'string') return this.audio(new Uint8Array(data as ArrayBuffer));
      const message = JSON.parse(data) as ServerMessage;
      if (message.type === 'challenge') this.send(this.join(message.nonce));
      else this.handle(message);
    };
    socket.onerror = () => {};
    socket.onclose = () => {
      if (!this.#stopped && this.#socket === socket) {
        this.#retry = setTimeout(() => this.connect(), 1000);
      }
    };
    return this;
  }

  protected send(message: ClientMessage): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  sendAudio(frame: Uint8Array): void {
    if (frame.length !== FRAME_BYTES) throw new Error('wrong frame size');
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(frame as BufferSource);
  }

  leave(): void { this.send({ type: 'leave' }); }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#socket?.close();
  }

  /** Drops the connection as a lost network would. It reconnects by itself. */
  dropConnection(): void { this.#socket?.close(); }

  protected common(message: ServerMessage, events: SessionEvents): void {
    if (message.type === 'live') events.onLive?.(message.live);
    else if (message.type === 'error') events.onError?.(message.message);
    else if (message.type === 'receipt') {
      this.stop();
      events.onReceipt?.(message.receipt);
    }
  }
}

export interface StudentOptions extends PayerOptions, SessionEvents {
  url: string;
  /** Called before a voucher leaves the device, so a reload never signs less. */
  onSigned?(voucher: Voucher): void;
}

export class StudentSession extends Session {
  readonly #options: StudentOptions;
  #payer: Payer;

  constructor(options: StudentOptions) {
    super(options.url);
    this.#options = options;
    this.#payer = new Payer(options);
  }

  get signed(): bigint { return this.#payer.signed; }

  muteTutor(muted: boolean): void { this.send({ type: 'mute_tutor', muted }); }

  protected join(nonce: string): ClientMessage {
    // Frames lost with the old connection must not count, so start a new count.
    this.#payer = new Payer({ ...this.#options, signed: this.#payer.signed });
    const { key, channel } = this.#options;
    return {
      type: 'join_student', channel,
      signature: sign(key, joinBytes(nonce)), voucher: toWire(this.#payer.current()),
    };
  }

  protected override audio(frame: Uint8Array): void {
    const voucher = this.#payer.onFrame(performance.now());
    if (voucher) {
      this.#options.onSigned?.(voucher);
      this.send({ type: 'voucher', ...toWire(voucher) });
      this.#options.onAmount?.(voucher.amount);
    }
    this.#options.onAudio?.(frame);
  }

  protected handle(message: ServerMessage): void {
    if (message.type === 'ending') this.#options.onEnding?.(message.reason);
    this.common(message, this.#options);
  }
}

export interface TutorOptions extends TutorBookOptions, SessionEvents {
  url: string;
  onMute?(muted: boolean): void;
}

export class TutorSession extends Session {
  readonly #options: TutorOptions;
  readonly book: TutorBook;

  constructor(options: TutorOptions) {
    super(options.url);
    this.#options = options;
    this.book = new TutorBook(options);
  }

  protected join(nonce: string): ClientMessage {
    const { closeKey, channel } = this.#options;
    return { type: 'join_tutor', channel, signature: sign(closeKey, joinBytes(nonce)) };
  }

  protected override audio(frame: Uint8Array): void { this.#options.onAudio?.(frame); }

  protected handle(message: ServerMessage): void {
    if (message.type === 'lesson') this.#accept(message.voucher);
    else if (message.type === 'voucher') this.#accept(message);
    else if (message.type === 'mute_tutor') this.#options.onMute?.(message.muted);
    else if (message.type === 'ending') {
      this.#accept(message.voucher);
      const amount = BigInt(message.voucher.amount);
      const signature = this.book.approve(amount);
      if (signature) this.send({ type: 'approval', amount: amount.toString(), signature });
      this.#options.onEnding?.(message.reason);
    }
    this.common(message, this.#options);
  }

  #accept(wire: WireVoucher): void {
    if (this.book.accept(fromWire(wire))) this.#options.onAmount?.(this.book.earned);
    else this.#options.onError?.('The server sent an invalid voucher.');
  }
}

export interface LobbyOptions {
  url: string;
  tutor: string;
  closeKey: Keypair;
  onIncoming(channel: string, student: string): void;
  onWaiting?(): void;
  onError?(message: string): void;
}

/** Keeps a tutor reachable. Calls `onIncoming` for each student who opens a lesson. */
export class TutorLobby extends Session {
  readonly #options: LobbyOptions;

  constructor(options: LobbyOptions) {
    super(options.url);
    this.#options = options;
  }

  protected join(nonce: string): ClientMessage {
    const { tutor, closeKey } = this.#options;
    return { type: 'wait_tutor', tutor, signature: sign(closeKey, joinBytes(nonce)) };
  }

  protected handle(message: ServerMessage): void {
    if (message.type === 'waiting') this.#options.onWaiting?.();
    else if (message.type === 'incoming') this.#options.onIncoming(message.channel, message.student);
    else if (message.type === 'error') this.#options.onError?.(message.message);
  }
}
