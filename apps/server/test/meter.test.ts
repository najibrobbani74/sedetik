import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CREDIT_SECONDS, Meter } from '../src/meter.ts';

/** Offers audio in real time and returns how many frames were delivered. */
function play(meter: Meter, seconds: number, from = 0): number {
  let delivered = 0;
  for (let i = 1; i <= seconds * 50; i++) if (meter.deliver(from + i * 20)) delivered++;
  return delivered;
}

test('an unpaid student hears only the credit', () => {
  const meter = new Meter(10n, 1_000n);
  assert.equal(play(meter, 20), CREDIT_SECONDS * 50);
  assert.ok(meter.blocked);
  assert.ok(meter.accept(10n));
  assert.equal(play(meter, 20, 20_000), 50);
});

test('audio stops exactly at the end of the deposit', () => {
  const meter = new Meter(10n, 25n);
  assert.equal(play(meter, 20), 100);
  assert.ok(meter.accept(20n));
  assert.ok(meter.exhausted);
  assert.equal(play(meter, 5, 20_000), 0);
});

test('rejects vouchers that go down, repeat, split a second or exceed the deposit', () => {
  const meter = new Meter(10n, 105n);
  assert.ok(meter.accept(50n));
  for (const amount of [50n, 40n, 55n, 110n, 0n, -10n]) assert.ok(!meter.accept(amount));
  assert.equal(meter.paid, 50n);
});

test('a tutor cannot send audio faster than real time', () => {
  const meter = new Meter(1n, 1_000n);
  meter.accept(500n);
  let delivered = 0;
  for (let i = 0; i < 5_000; i++) if (meter.deliver(0)) delivered++;
  assert.equal(delivered, 50);
});

test('resumes from the paid amount', () => {
  const meter = new Meter(10n, 1_000n, 70n);
  assert.equal(meter.paidSeconds, 7);
  assert.equal(play(meter, 20), CREDIT_SECONDS * 50);
  meter.reconnect();
  assert.equal(play(meter, 20, 20_000), CREDIT_SECONDS * 50);
});
