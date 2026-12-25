import { DatabaseSync } from 'node:sqlite';
import type { EndReason, Receipt } from '@sedetik/protocol';

export interface LessonRow {
  channel: string;
  tutor: string;
  student: string;
  rate: bigint;
  deposit: bigint;
  voucherKey: string;
  paid: bigint;
  voucher: string;
  approval: string | null;
  startedAt: number;
  reason: EndReason | null;
  receipt: Receipt | null;
}

/** Vouchers are money, so each one is on disk before the student hears more. */
export class Store {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS lessons (
        channel TEXT PRIMARY KEY, tutor TEXT NOT NULL, student TEXT NOT NULL,
        rate TEXT NOT NULL, deposit TEXT NOT NULL, voucher_key TEXT NOT NULL,
        paid TEXT NOT NULL, voucher TEXT NOT NULL, approval TEXT,
        started_at INTEGER NOT NULL, reason TEXT, receipt TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    `);
  }

  save(row: LessonRow): void {
    this.#db.prepare(`
      INSERT INTO lessons VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (channel) DO UPDATE SET paid = excluded.paid, voucher = excluded.voucher,
        approval = excluded.approval, reason = excluded.reason, receipt = excluded.receipt
    `).run(
      row.channel, row.tutor, row.student, String(row.rate), String(row.deposit), row.voucherKey,
      String(row.paid), row.voucher, row.approval, row.startedAt, row.reason,
      row.receipt && JSON.stringify(row.receipt),
    );
  }

  get(channel: string): LessonRow | undefined {
    const row = this.#db.prepare('SELECT * FROM lessons WHERE channel = ?').get(channel);
    return row && parse(row);
  }

  /** Lessons that still owe someone a payout, including failed attempts. */
  unfinished(): LessonRow[] {
    return this.#db.prepare(`
      SELECT * FROM lessons WHERE receipt IS NULL OR receipt ->> 'kind' = 'failed'
    `).all().map(parse);
  }

  setting(name: string, create: () => string): string {
    const row = this.#db.prepare('SELECT value FROM settings WHERE name = ?').get(name);
    if (row) return String(row.value);
    const value = create();
    this.#db.prepare('INSERT INTO settings VALUES (?, ?)').run(name, value);
    return value;
  }

  close(): void { this.#db.close(); }
}

function parse(row: Record<string, unknown>): LessonRow {
  return {
    channel: String(row.channel),
    tutor: String(row.tutor),
    student: String(row.student),
    rate: BigInt(String(row.rate)),
    deposit: BigInt(String(row.deposit)),
    voucherKey: String(row.voucher_key),
    paid: BigInt(String(row.paid)),
    voucher: String(row.voucher),
    approval: row.approval === null ? null : String(row.approval),
    startedAt: Number(row.started_at),
    reason: row.reason as EndReason | null,
    receipt: row.receipt === null ? null : JSON.parse(String(row.receipt)),
  };
}
