import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'crypto';

// AES-256-GCM for secrets that must be readable again (TOTP keys), so a DB
// dump alone doesn't reveal them. The key is derived from JWT_SECRET: rotating
// it makes stored authenticator secrets unreadable (recovery codes still work).
const PREFIX = 'v1:';

const key = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET environment variable is not set');
  return createHash('sha256').update(`${secret}:totp`).digest();
};

export const secretBox = {
  seal(plain: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(), iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return (
      PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
    );
  },

  // Values without the prefix were stored before encryption was added.
  open(stored: string) {
    if (!stored.startsWith(PREFIX)) return stored;
    const raw = Buffer.from(stored.slice(PREFIX.length), 'base64');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key(),
      raw.subarray(0, 12),
    );
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([
      decipher.update(raw.subarray(28)),
      decipher.final(),
    ]).toString('utf8');
  },
};
