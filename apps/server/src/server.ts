import { randomBytes } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  FRAME_BYTES, joinBytes, verify, type ClientMessage, type ServerMessage,
} from '@sedetik/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { Lesson, type LessonContext, type Peer, type Role } from './lesson.ts';

/** About two seconds of audio waiting to be sent. */
const MAX_BUFFERED = 2 * 50 * FRAME_BYTES;

class Refused extends Error {}

/** Signs people in and connects them to their lesson. */
export class LessonServer {
  readonly #context: LessonContext;
  readonly #http: Server;
  readonly #sockets: WebSocketServer;
  readonly #lessons = new Map<string, Lesson>();
  readonly #lobby = new Map<string, Set<Peer>>();
  readonly #timer: NodeJS.Timeout;

  constructor(context: LessonContext, http: RequestListener = (_, res) => res.writeHead(404).end()) {
    this.#context = context;
    this.#http = createServer(http);
    this.#sockets = new WebSocketServer({ server: this.#http, path: '/ws', maxPayload: 4096 });
    this.#sockets.on('connection', (socket) => this.#connect(socket));
    this.#timer = setInterval(() => {
      const now = Date.now();
      for (const lesson of this.#lessons.values()) lesson.tick(now);
    }, 250);
  }

  /** Starts listening, then resumes or pays out lessons from before a restart. */
  async listen(port: number): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.#http.once('error', reject).listen(port, resolve);
    });
    for (const row of this.#context.store.unfinished()) {
      const lesson = this.#track(new Lesson(this.#context, row));
      if (lesson.ended) void lesson.payout();
    }
    return (this.#http.address() as AddressInfo).port;
  }

  /** Stops accepting audio, but lets payouts that already started finish. */
  async stop(): Promise<void> {
    clearInterval(this.#timer);
    for (const socket of this.#sockets.clients) socket.terminate();
    await new Promise((resolve) => this.#http.close(resolve));
    const ending = [...this.#lessons.values()].filter((lesson) => lesson.ended);
    await Promise.all(ending.map((lesson) => lesson.finished));
  }

  #track(lesson: Lesson): Lesson {
    this.#lessons.set(lesson.channel, lesson);
    void lesson.finished.then(() => this.#lessons.delete(lesson.channel));
    return lesson;
  }

  #connect(socket: WebSocket): void {
    const nonce = randomBytes(32).toString('hex');
    const peer: Peer = {
      send: (message: ServerMessage) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      },
      sendAudio: (frame) => {
        if (socket.readyState !== socket.OPEN || socket.bufferedAmount > MAX_BUFFERED) return false;
        socket.send(frame);
        return true;
      },
      close: () => socket.close(),
    };
    let joining = false;
    let seat: { lesson: Lesson; role: Role; closeKey?: string } | undefined;
    let leaveLobby: (() => void) | undefined;

    const onMessage = async (data: Buffer, binary: boolean) => {
      if (binary) {
        if (data.length === FRAME_BYTES) seat?.lesson.audio(seat.role, data);
        return;
      }
      const message = JSON.parse(data.toString()) as ClientMessage;
      if (seat) return seat.lesson.message(seat.role, message);
      if (joining) return;
      joining = true;
      if (message.type === 'join_student') {
        seat = { role: 'student', lesson: await this.#student(message, nonce) };
      } else if (message.type === 'join_tutor') {
        seat = { role: 'tutor', ...await this.#tutor(message, nonce) };
      } else if (message.type === 'wait_tutor') {
        const { closeKey } = await this.#context.payouts.tutor(message.tutor);
        if (!verify(closeKey, joinBytes(nonce), message.signature)) throw new Refused('Wrong key.');
        leaveLobby = this.#wait(message.tutor, peer);
      } else throw new Refused('Join first.');
      if (socket.readyState !== socket.OPEN) {
        leaveLobby?.();
        return;
      }
      if (seat) {
        if (seat.closeKey) seat.lesson.joinTutor(peer, seat.closeKey);
        else seat.lesson.joinStudent(peer);
        if (seat.lesson.needsTutor) this.#call(seat.lesson);
      }
    };

    socket.on('message', (data, binary) => {
      onMessage(data as Buffer, binary).catch((error) => {
        // Only our own refusals are explained. Others could leak internals.
        const refused = error instanceof Refused;
        if (!refused) console.error('socket:', error instanceof Error ? error.message : error);
        peer.send({ type: 'error', message: refused ? error.message : 'Could not join.' });
        if (!seat) socket.close();
      });
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      seat?.lesson.leave(seat.role, peer);
      leaveLobby?.();
    });
    peer.send({ type: 'challenge', nonce });
  }

  async #student(
    message: Extract<ClientMessage, { type: 'join_student' }>, nonce: string,
  ): Promise<Lesson> {
    const { channel, signature, voucher } = message;
    const { payouts, store } = this.#context;
    let lesson = this.#lessons.get(channel);
    if (!lesson) {
      if (store.get(channel)) throw new Refused('This lesson is over.');
      const chain = await payouts.lesson(channel);
      if (chain.closed || chain.refundStarted) throw new Refused('This lesson is over.');
      if (!verify(chain.voucherKey, joinBytes(nonce), signature)) throw new Refused('Wrong key.');
      // Another socket may have created it while we were reading the chain.
      lesson = this.#lessons.get(channel) ?? this.#track(new Lesson(this.#context, {
        channel, tutor: chain.tutor, student: chain.student, rate: chain.rate,
        deposit: chain.deposit, voucherKey: chain.voucherKey, paid: 0n, voucher: '',
        approval: null, startedAt: Date.now(), reason: null, receipt: null,
      }));
    }
    if (!verify(lesson.voucherKey, joinBytes(nonce), signature)) throw new Refused('Wrong key.');
    if (!lesson.pay(voucher)) throw new Refused('Invalid voucher.');
    return lesson;
  }

  async #tutor(
    message: Extract<ClientMessage, { type: 'join_tutor' }>, nonce: string,
  ): Promise<{ lesson: Lesson; closeKey: string }> {
    const lesson = this.#lessons.get(message.channel);
    if (!lesson) throw new Refused('No student is waiting in this lesson.');
    const { closeKey } = await this.#context.payouts.tutor(lesson.tutor);
    if (!verify(closeKey, joinBytes(nonce), message.signature)) throw new Refused('Wrong key.');
    return { lesson, closeKey };
  }

  #wait(tutor: string, peer: Peer): () => void {
    const peers = this.#lobby.get(tutor) ?? new Set();
    this.#lobby.set(tutor, peers.add(peer));
    peer.send({ type: 'waiting' });
    for (const lesson of this.#lessons.values()) {
      if (lesson.tutor === tutor && lesson.needsTutor) {
        peer.send({ type: 'incoming', channel: lesson.channel, student: lesson.student });
      }
    }
    return () => {
      peers.delete(peer);
      if (peers.size === 0) this.#lobby.delete(tutor);
    };
  }

  #call(lesson: Lesson): void {
    for (const peer of this.#lobby.get(lesson.tutor) ?? []) {
      peer.send({ type: 'incoming', channel: lesson.channel, student: lesson.student });
    }
  }
}
