/** JSON messages on the lesson socket. Amounts are decimal strings. */
export type EndReason =
  | 'student_left' | 'tutor_left' | 'deposit_used' | 'payment_stopped'
  | 'disconnected' | 'time_limit';

export interface WireVoucher { amount: string; signature: string }

export type ClientMessage =
  | { type: 'join_student'; channel: string; signature: string; voucher: WireVoucher }
  | { type: 'join_tutor'; channel: string; signature: string }
  | { type: 'wait_tutor'; tutor: string; signature: string }
  | { type: 'voucher'; amount: string; signature: string }
  | { type: 'approval'; amount: string; signature: string }
  /** Demo only: asks a bot tutor to go silent. People's clients ignore it. */
  | { type: 'mute_tutor'; muted: boolean }
  | { type: 'leave' };

export interface LessonInfo {
  channel: string;
  tutor: string;
  student: string;
  rate: string;
  deposit: string;
  voucherKey: string;
}

export type ServerMessage =
  | { type: 'challenge'; nonce: string }
  | { type: 'waiting' }
  | { type: 'incoming'; channel: string; student: string }
  | { type: 'lesson'; lesson: LessonInfo; voucher: WireVoucher }
  | { type: 'live'; live: boolean }
  | { type: 'voucher'; amount: string; signature: string }
  | { type: 'mute_tutor'; muted: boolean }
  | { type: 'ending'; reason: EndReason; voucher: WireVoucher }
  | { type: 'receipt'; receipt: Receipt }
  | { type: 'error'; message: string };

export interface Receipt {
  /** `closed` refunded the student. `settled` only paid the tutor. */
  kind: 'closed' | 'settled' | 'unused' | 'failed';
  hash: string | null;
  paid: string;
  refund: string;
  seconds: number;
}
