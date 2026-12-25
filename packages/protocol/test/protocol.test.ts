import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import {
  FRAMES_PER_SECOND, Payer, TutorBook, approvalBytes, fromHex, publicHex, sign, toHex, verify,
  voucherBytes,
} from '../src/index.ts';

const network = Networks.TESTNET;
const channel = 'CB5PUGYZYXKZJ74AV4ZXZBNAHXFGGRMZSVQV4CY4Y4YMLJVSDMPP6GUW';
const router = 'CBY3WEQ74ESUP4PKPRK7DYLTEBOMT4HD7WZ6CJQEBLBSOK5WII4ORSKB';
const key = Keypair.random();
const RATE = 1_000n;

function listen(payer: Payer, seconds: number, from = 0, speed = 1) {
  const signed: bigint[] = [];
  for (let i = 1; i <= seconds * FRAMES_PER_SECOND; i++) {
    const voucher = payer.onFrame(from + (i * 20) / speed);
    if (voucher) signed.push(voucher.amount);
  }
  return signed;
}
const payer = (extra = {}) =>
  new Payer({ network, channel, key, rate: RATE, deposit: 100_000n, ...extra });

test('signs once per full second heard, never before', () => {
  const p = payer();
  assert.deepEqual(listen(p, 0.98), []);
  assert.equal(p.onFrame(1000)?.amount, RATE);
  assert.deepEqual(listen(payer(), 4), [1_000n, 2_000n, 3_000n, 4_000n]);
});

test('no audio means no payment, however long the call lasts', () => {
  const p = payer();
  listen(p, 3);
  assert.equal(p.onFrame(60_000), null);
  assert.equal(p.signed, 3_000n);
});

test('a flood of frames cannot charge faster than the clock', () => {
  const p = payer();
  listen(p, 60, 0, 60);
  assert.ok(p.signed <= 3n * RATE, `signed ${p.signed}`);
});

test('never signs more than the deposit', () => {
  const p = payer({ deposit: 2_500n });
  listen(p, 10);
  assert.equal(p.signed, 2_000n);
});

test('continues from its own record after a reconnect', () => {
  const p = payer({ signed: 7_000n });
  assert.equal(p.current().amount, 7_000n);
  assert.deepEqual(listen(p, 1), [8_000n]);
});

test('vouchers fail for another amount, channel, network or key', () => {
  const { amount, signature } = payer({ signed: 5_000n }).current();
  const pub = publicHex(key);
  assert.ok(verify(pub, voucherBytes(network, channel, amount), signature));
  assert.ok(!verify(pub, voucherBytes(network, channel, amount + 1n), signature));
  assert.ok(!verify(pub, voucherBytes(network, router, amount), signature));
  assert.ok(!verify(pub, voucherBytes(Networks.PUBLIC, channel, amount), signature));
  assert.ok(!verify(publicHex(Keypair.random()), voucherBytes(network, channel, amount), signature));
  for (const bad of ['', 'zz', signature.slice(2)]) {
    assert.ok(!verify(pub, voucherBytes(network, channel, amount), bad));
  }
});

test('a voucher can never be used as a closing approval', () => {
  assert.notDeepEqual(
    voucherBytes(network, channel, 1n), approvalBytes(network, router, channel, 1n));
});

test('the tutor keeps the best voucher and refuses to close below it', () => {
  const closeKey = Keypair.random();
  const book = new TutorBook({ network, router, channel, voucherKey: publicHex(key), closeKey });
  const at = (signed: bigint) => payer({ signed }).current();
  assert.equal(book.approve(0n), null);
  assert.ok(book.accept(at(5_000n)));
  assert.ok(book.accept(at(2_000n)));
  assert.equal(book.earned, 5_000n);
  assert.ok(!book.accept({ amount: 9_000n, signature: at(5_000n).signature }));
  assert.equal(book.approve(4_999n), null);
  const approval = book.approve(5_000n);
  assert.ok(verify(publicHex(closeKey), approvalBytes(network, router, channel, 5_000n), approval!));
});

test('hex round-trips and rejects junk', () => {
  const bytes = Uint8Array.from([0, 1, 254, 255]);
  assert.deepEqual(fromHex(toHex(bytes)), bytes);
  assert.throws(() => fromHex('abc'));
  assert.equal(sign(key, bytes).length, 128);
});
