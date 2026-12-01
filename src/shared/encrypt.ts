import * as jwt from 'jsonwebtoken';
import * as bcrypt from 'bcrypt';
import { createHash, randomUUID } from 'crypto';

export class encrypt {
  // Async: the sync variants block the event loop for the whole hash
  // (~250 ms at cost 12), so a burst of logins would stall every request.
  static async encryptpass(password: string) {
    return bcrypt.hash(password, 12);
  }

  static comparepassword(hashPassword: string, password: string) {
    return bcrypt.compare(password, hashPassword);
  }

  // `v` is User.token_version; bumping it invalidates every issued token
  // (see UserService.getMe).
  static generateToken(payload: { id: string; v: number }) {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('JWT_SECRET environment variable is not set');
    // Same lifetime as the cookie. The random id keeps two logins in the same
    // second from producing one token, which logout would then end for both.
    return jwt.sign(payload, secret, { expiresIn: '7d', jwtid: randomUUID() });
  }

  // Proves the password (or Google) step of a login with 2FA on. Signed with a
  // different key than session tokens, so it can't be used as one.
  static generateMfaToken(payload: { id: string; v: number }) {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('JWT_SECRET environment variable is not set');
    return jwt.sign(payload, `${secret}:mfa`, { expiresIn: '5m' });
  }

  static verifyMfaToken(token: string) {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('JWT_SECRET environment variable is not set');
    return jwt.verify(token, `${secret}:mfa`) as jwt.JwtPayload & {
      id: string;
      v: number;
    };
  }

  // Emailed one-time tokens (verification, password reset, shelter invite)
  // are stored as this hash, so a DB leak doesn't hand out working links.
  static hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  static verifyToken(
    token: string,
  ): jwt.JwtPayload & { id: string; v?: number } {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('JWT_SECRET environment variable is not set');
    return jwt.verify(token, secret) as jwt.JwtPayload & {
      id: string;
      v?: number;
    };
  }
}
