import { Address, Keypair, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk';

const text = new TextEncoder();
const i128 = (value: bigint) => nativeToScVal(value, { type: 'i128' });

/** XDR of a contract struct: a map with its symbol keys in alphabetical order. */
function structBytes(fields: [string, xdr.ScVal][]): Uint8Array {
  const entries = fields.map(([key, val]) =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val }));
  return new Uint8Array(xdr.ScVal.scvMap(entries).toXDR());
}

const networkId = (passphrase: string) =>
  xdr.ScVal.scvBytes(hash(text.encode(passphrase) as Buffer));

/** Same bytes as the channel contract's `prepare_commitment`. */
export function voucherBytes(network: string, channel: string, amount: bigint): Uint8Array {
  return structBytes([
    ['amount', i128(amount)],
    ['channel', Address.fromString(channel).toScVal()],
    ['domain', xdr.ScVal.scvSymbol('chancmmt')],
    ['network', networkId(network)],
  ]);
}

/** Same bytes as the router contract's `close_message`. */
export function approvalBytes(
  network: string, router: string, channel: string, amount: bigint,
): Uint8Array {
  return structBytes([
    ['amount', i128(amount)],
    ['channel', Address.fromString(channel).toScVal()],
    ['domain', xdr.ScVal.scvSymbol('sdtkclose')],
    ['network', networkId(network)],
    ['router', Address.fromString(router).toScVal()],
  ]);
}

/** Proves control of a key to the server. Text, so it can never be a voucher. */
export const joinBytes = (nonce: string): Uint8Array => text.encode(`sedetik join ${nonce}`);

export const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export function fromHex(hex: string): Uint8Array {
  if (!/^([0-9a-f]{2})*$/.test(hex)) throw new Error('invalid hex');
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

export const sign = (key: Keypair, bytes: Uint8Array): string =>
  toHex(key.sign(bytes as Buffer));

/** `publicKey` is the raw ed25519 key in hex. Malformed input is just invalid. */
export function verify(publicKey: string, bytes: Uint8Array, signature: string): boolean {
  try {
    const raw = fromHex(signature);
    if (raw.length !== 64) return false;
    return rawKey(publicKey).verify(bytes as Buffer, raw as Buffer);
  } catch {
    return false;
  }
}

export const publicHex = (key: Keypair): string => toHex(key.rawPublicKey());

function rawKey(hex: string): Keypair {
  const key = fromHex(hex);
  if (key.length !== 32) throw new Error('invalid key');
  return new Keypair({ type: 'ed25519', publicKey: key as Buffer } as never);
}
