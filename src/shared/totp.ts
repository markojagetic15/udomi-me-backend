import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

// RFC 6238 TOTP (HMAC-SHA1, 30 s steps, 6 digits): what Google
// Authenticator, Authy, 1Password etc. all speak. Secrets are base32.
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SECONDS = 30;

const base32Encode = (buf: Buffer) => {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = ((value << 8) | byte) & 0xffffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
};

const base32Decode = (input: string) => {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of input.toUpperCase().replace(/[\s=]/g, '')) {
    const i = ALPHABET.indexOf(char);
    if (i < 0) continue;
    value = ((value << 5) | i) & 0xffffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
};

const codeAt = (key: Buffer, step: number) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const n = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return n.toString().padStart(6, '0');
};

export const totp = {
  generateSecret: () => base32Encode(randomBytes(20)),

  otpauthUrl: (secret: string, account: string, issuer = 'Udomi me') =>
    `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}` +
    `?secret=${secret}&issuer=${encodeURIComponent(issuer)}`,

  // Returns the matching time step (callers store it to refuse replays), or
  // null. Accepts one step either side for phone clock drift.
  verify(secret: string, input: string, now = Date.now()): number | null {
    const code = input.replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) return null;
    const key = base32Decode(secret);
    const current = Math.floor(now / 1000 / STEP_SECONDS);
    for (const step of [current - 1, current, current + 1]) {
      if (timingSafeEqual(Buffer.from(codeAt(key, step)), Buffer.from(code)))
        return step;
    }
    return null;
  },
};
