import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { User } from '@domain/user/User.entity';
import { encrypt } from '@shared/encrypt';
import { RegisterDto } from '@application/dto/auth/register.dto';
import { LoginDto } from '@application/dto/auth/login.dto';
import { UserRepository } from '@infrastructure/user.repository';
import { ForgotPasswordDto } from '@application/dto/auth/forgot-password.dto';
import { AuthRepository } from '@infrastructure/auth.repository';
import { ResetPasswordDto } from '@application/dto/auth/reset-password.dto';
import { Response } from 'express';
import { MailService, frontendUrl } from '@shared/mail.service';
import { emailCopy } from '@services/notification/email-copy';
import { UserService } from '@services/user/user.service';
import { totp } from '@shared/totp';
import { secretBox } from '@shared/secret-box';

const RESET_TTL_MS = 60 * 60 * 1000;
const MFA_COOKIE = 'mfa';
const MFA_MAX_ATTEMPTS = 5;
const MFA_WINDOW_MINUTES = 15;
const RECOVERY_CODE_COUNT = 10;

// Typed back by hand, so case, spaces and dashes don't matter.
const hashRecoveryCode = (code: string) =>
  encrypt.hashToken(code.toLowerCase().replace(/[\s-]/g, ''));

// `codes` are shown to the user once; only `hashes` are stored.
const newRecoveryCodes = () => {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    randomBytes(8).toString('hex').match(/.{4}/g).join('-'),
  );
  return { codes, hashes: codes.map(hashRecoveryCode) };
};

@Injectable()
export class AuthService {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly authRepository: AuthRepository,
    private readonly userService: UserService,
    private readonly mail: MailService,
  ) {}

  private setAuthCookie(res: Response, token: string) {
    res.cookie('token', token, {
      httpOnly: true,
      // req.secure (not NODE_ENV) so login still works over plain HTTP before
      // TLS is set up — browsers drop Secure cookies on http://. Relies on
      // `trust proxy` in main.ts + nginx's X-Forwarded-Proto.
      secure: res.req.secure,
      // 'lax' (not 'strict'): the cookie must survive top-level navigations
      // from other sites — the Google OAuth redirect and links in emails.
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
  }

  // Last step of every login: straight in, or (2FA on) a short-lived pending
  // cookie that POST /login/2fa exchanges for the session.
  private startSession(user: User, res: Response) {
    if (!user.totp_enabled) {
      this.setAuthCookie(res, this.tokenFor(user));
      return user;
    }
    res.cookie(
      MFA_COOKIE,
      encrypt.generateMfaToken({ id: user.id, v: user.token_version ?? 0 }),
      {
        httpOnly: true,
        secure: res.req.secure,
        sameSite: 'lax',
        maxAge: 5 * 60 * 1000,
      },
    );
    return { mfa_required: true };
  }

  // Accepts an authenticator code or an unused recovery code, once each, with
  // a per-account limit on tries.
  private async acceptCode(user: User, code: string) {
    const attempts = await this.userRepository.countTotpAttempt(
      user.id,
      MFA_WINDOW_MINUTES,
    );
    if (attempts > MFA_MAX_ATTEMPTS) {
      throw new HttpException(
        'TOO_MANY_2FA_ATTEMPTS',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    let ok = false;
    if (/^\s*\d{3}\s?\d{3}\s*$/.test(code)) {
      const step = user.totp_secret
        ? totp.verify(secretBox.open(user.totp_secret), code)
        : null;
      ok =
        step !== null &&
        (await this.userRepository.claimTotpStep(user.id, step));
    } else if (user.totp_enabled) {
      ok = await this.userRepository.claimRecoveryCode(
        user.id,
        hashRecoveryCode(code),
      );
    }
    if (!ok) throw new BadRequestException('INVALID_2FA_CODE');
    await this.userRepository.save({
      id: user.id,
      totp_attempts: 0,
      totp_attempts_since: null,
    });
  }

  private tokenFor(user: Pick<User, 'id' | 'token_version'>) {
    return encrypt.generateToken({ id: user.id, v: user.token_version ?? 0 });
  }

  private lang(user: Pick<User, 'language'>) {
    return user.language === 'en' ? 'en' : 'hr';
  }

  // `token` is the raw one for the link; the user row holds only its hash.
  private sendVerification(user: User, token: string) {
    return this.mail.send(
      { email: user.email, name: `${user.first_name} ${user.last_name}` },
      emailCopy.verify(this.lang(user), {
        name: user.first_name,
        token,
      }),
      this.lang(user),
    );
  }

  async login(body: LoginDto, res: Response) {
    const user = await this.userRepository.findByEmail(body.email);

    // Same message for unknown email and wrong password — don't reveal which
    // addresses have accounts.
    const invalid = new UnauthorizedException('INVALID_CREDENTIALS');
    if (!user) throw invalid;
    if (!user.password)
      throw new UnauthorizedException(
        // Shelter opened by the team that hasn't used its invite link yet.
        user.account_type === 'shelter' ? 'PASSWORD_NOT_SET' : 'GOOGLE_ACCOUNT',
      );
    if (!(await encrypt.comparepassword(user.password, body.password)))
      throw invalid;
    if (user.is_banned) throw new ForbiddenException('ACCOUNT_BANNED');

    return this.startSession(user, res);
  }

  async verifyLogin2fa(mfaToken: string, code: string, res: Response) {
    let pending: { id: string; v: number };
    try {
      pending = encrypt.verifyMfaToken(mfaToken);
    } catch {
      throw new UnauthorizedException('MFA_EXPIRED');
    }
    const user = await this.userRepository.findById(pending.id);
    if (!user || !user.totp_enabled || pending.v !== user.token_version)
      throw new UnauthorizedException('MFA_EXPIRED');
    if (user.is_banned) throw new ForbiddenException('ACCOUNT_BANNED');

    await this.acceptCode(user, code);
    res.clearCookie(MFA_COOKIE, {
      httpOnly: true,
      sameSite: 'lax',
      secure: res.req.secure,
    });
    this.setAuthCookie(res, this.tokenFor(user));
    return user;
  }

  // Step 1 of turning 2FA on: a fresh secret for the authenticator app. It
  // isn't active until confirmed with a code (enable2fa).
  async setup2fa(authToken: string) {
    // Verified only (once email works): 2FA set up by someone who doesn't own
    // the address would lock the real owner out.
    const me = await this.userService.requireVerified(authToken);
    if (me.totp_enabled) throw new BadRequestException('TWO_FACTOR_ALREADY_ON');
    const secret = totp.generateSecret();
    await this.userRepository.save({
      id: me.id,
      totp_secret: secretBox.seal(secret),
    });
    return { secret, otpauth_url: totp.otpauthUrl(secret, me.email) };
  }

  // Signs out every other session, which logged in without a code, and keeps
  // this one.
  async enable2fa(authToken: string, code: string, res: Response) {
    const me = await this.userService.getMe(authToken, []);
    if (me.totp_enabled) throw new BadRequestException('TWO_FACTOR_ALREADY_ON');
    await this.acceptCode(me, code);
    const { codes, hashes } = newRecoveryCodes();
    const token_version = (me.token_version ?? 0) + 1;
    await this.userRepository.save({
      id: me.id,
      totp_enabled: true,
      totp_recovery_codes: hashes,
      token_version,
    });
    this.setAuthCookie(res, this.tokenFor({ id: me.id, token_version }));
    return { totp_enabled: true, recovery_codes: codes };
  }

  async disable2fa(authToken: string, code: string) {
    const me = await this.userService.getMe(authToken, []);
    if (!me.totp_enabled) return { totp_enabled: false };
    await this.acceptCode(me, code);
    await this.userRepository.save({
      id: me.id,
      totp_enabled: false,
      totp_secret: null,
      totp_last_step: null,
      totp_recovery_codes: null,
    });
    return { totp_enabled: false };
  }

  // A new set replaces the old one (also how accounts that enabled 2FA before
  // recovery codes existed get theirs).
  async regenerateRecoveryCodes(authToken: string, code: string) {
    const me = await this.userService.getMe(authToken, []);
    if (!me.totp_enabled) throw new BadRequestException('TWO_FACTOR_OFF');
    await this.acceptCode(me, code);
    const { codes, hashes } = newRecoveryCodes();
    await this.userRepository.save({ id: me.id, totp_recovery_codes: hashes });
    return { recovery_codes: codes };
  }

  async signup(body: RegisterDto, res: Response) {
    const { first_name, last_name, email, password } = body;

    const existingUser = await this.userRepository.findByEmail(email);
    if (existingUser) {
      throw new ConflictException(
        existingUser.password ? 'EMAIL_TAKEN' : 'GOOGLE_ACCOUNT',
      );
    }

    const user = new User();
    user.id = uuidv4();
    user.first_name = first_name.trim();
    user.last_name = last_name.trim();
    user.email = email.trim().toLowerCase();
    user.password = await encrypt.encryptpass(password);
    user.is_verified = false;
    const verificationToken = uuidv4();
    user.verification_token = encrypt.hashToken(verificationToken);
    user.language = body.language ?? 'hr';

    await this.userRepository.save(user);
    await this.sendVerification(user, verificationToken);

    this.setAuthCookie(res, this.tokenFor(user));
    return user;
  }

  async resendVerification(token: string) {
    const me = await this.userService.getMe(token, []);
    if (me.is_verified) return { message: 'Already verified' };
    if (!this.mail.isConfigured()) {
      throw new HttpException(
        'EMAIL_NOT_CONFIGURED',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const verificationToken = uuidv4();
    me.verification_token = encrypt.hashToken(verificationToken);
    await this.userRepository.save(me);
    await this.sendVerification(me, verificationToken);
    return { message: 'Verification email sent' };
  }

  async verifyEmail(token: string) {
    const user = await this.userRepository.findByVerificationToken(token);
    if (!user) {
      throw new BadRequestException('INVALID_VERIFICATION_LINK');
    }
    user.is_verified = true;
    user.verification_token = null;
    await this.userRepository.save(user);
    return { message: 'Email verified successfully' };
  }

  // Signs out every other session (token_version bump) and re-issues the
  // cookie for this one, so the caller stays logged in.
  async changePassword(
    authToken: string,
    currentPassword: string,
    newPassword: string,
    res: Response,
  ) {
    const user = await this.userService.getMe(authToken, []);

    if (!user.password) {
      throw new BadRequestException('GOOGLE_ACCOUNT');
    }
    if (!(await encrypt.comparepassword(user.password, currentPassword))) {
      throw new UnauthorizedException('WRONG_PASSWORD');
    }

    user.password = await encrypt.encryptpass(newPassword);
    user.token_version = (user.token_version ?? 0) + 1;
    await this.userRepository.save(user);
    this.setAuthCookie(res, this.tokenFor(user));
    return { message: 'Password changed successfully' };
  }

  async forgotPassword(body: ForgotPasswordDto) {
    const generic = {
      message: 'If that email exists, a reset link has been sent.',
    };
    const user = await this.userRepository.findByEmail(body.email);
    // Google-only accounts get the same generic answer (no account enumeration).
    // Team-created shelters have no password yet either, but may set one here
    // when their invite link expired.
    const canReset = user?.password || user?.account_type === 'shelter';
    if (!user || !canReset || user.is_banned) return generic;

    const token = {
      token: uuidv4(),
      userId: user.id,
      expiration: new Date(Date.now() + RESET_TTL_MS),
    };
    await this.authRepository.save(token);
    await this.mail.send(
      { email: user.email, name: `${user.first_name} ${user.last_name}` },
      emailCopy.reset(this.lang(user), { token: token.token }),
      this.lang(user),
    );
    return generic;
  }

  // Shared by the pre-check (page load) and the actual reset, so both give the
  // same answer. Used links are deleted on use, so they read as invalid.
  private async userForResetToken(token: string) {
    const tokenData = token
      ? await this.authRepository.findByToken(token)
      : null;
    if (!tokenData) throw new BadRequestException('INVALID_RESET_LINK');
    if (tokenData.expiration < new Date()) {
      throw new BadRequestException('RESET_LINK_EXPIRED');
    }
    const user = await this.userRepository.findById(tokenData.userId);
    if (!user || user.is_banned)
      throw new BadRequestException('INVALID_RESET_LINK');
    return user;
  }

  // Lets the reset page validate the link before the user types a password.
  async checkResetToken(token: string) {
    const user = await this.userForResetToken(token);
    const [name, domain] = user.email.split('@');
    return { valid: true, email: `${name.charAt(0)}•••@${domain}` };
  }

  async resetPassword(body: ResetPasswordDto) {
    const user = await this.userForResetToken(body.token);

    user.password = await encrypt.encryptpass(body.password);
    // Resetting via email proves ownership of the address.
    user.is_verified = true;
    // Whoever knew the old password is signed out everywhere.
    user.token_version = (user.token_version ?? 0) + 1;
    await this.userRepository.save(user);
    await this.authRepository.deleteForUser(user.id);
    return { message: 'Password reset successfully' };
  }

  // Ends this session only: the token stops working even if it was copied.
  async logout(authToken: string | undefined, res: Response) {
    if (authToken) {
      let expires: number | undefined;
      try {
        expires = encrypt.verifyToken(authToken).exp;
      } catch {
        // Invalid or expired: nothing to revoke.
      }
      if (expires) {
        await this.authRepository.revokeSession(
          authToken,
          new Date(expires * 1000),
        );
      }
    }
    res.clearCookie('token', {
      httpOnly: true,
      sameSite: 'lax',
      secure: res.req.secure,
    });
    return { message: 'Logged out' };
  }

  async googleLoginAndRegister(
    profile: {
      email: string;
      firstName: string;
      lastName: string;
      picture?: string;
    },
    res: Response,
  ) {
    let user = await this.userRepository.findByEmail(profile.email);

    if (user?.is_banned) {
      return res.redirect(`${frontendUrl()}/login?error=banned`);
    }

    if (!user) {
      const created = new User();
      created.id = uuidv4();
      created.email = profile.email.toLowerCase();
      created.first_name = profile.firstName || profile.email.split('@')[0];
      created.last_name = profile.lastName || '';
      created.password = '';
      created.is_verified = true;
      created.verification_token = null;
      user = await this.userRepository.save(created);
    } else if (!user.is_verified) {
      // Google has verified the address, but whoever created this account never
      // did: it may not be the same person. Drop every credential they set and
      // end their sessions, so they can't get back in.
      user.is_verified = true;
      user.verification_token = null;
      user.password = '';
      user.token_version = (user.token_version ?? 0) + 1;
      user.totp_enabled = false;
      user.totp_secret = null;
      user.totp_last_step = null;
      user.totp_recovery_codes = null;
      await this.userRepository.save(user);
      await this.authRepository.deleteForUser(user.id);
    }

    // The cookie carries the session (or the pending 2FA step); nothing
    // sensitive goes in the URL.
    const started = this.startSession(user, res);
    res.redirect(
      'mfa_required' in started
        ? `${frontendUrl()}/login?mfa=1`
        : `${frontendUrl()}/google-callback`,
    );
  }
}
