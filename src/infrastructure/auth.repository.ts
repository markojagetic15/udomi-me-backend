import { Injectable } from '@nestjs/common';
import { LessThan } from 'typeorm';
import { RevokedToken } from '@domain/auth/RevokedToken.entity';
import { AppDataSource } from '@config/data-source';
import { PasswordResetToken } from '@domain/auth/PasswordResetToken.entity';
import { dbCall } from '@shared/db-call';
import { encrypt } from '@shared/encrypt';

@Injectable()
export class AuthRepository {
  private readonly authRepository =
    AppDataSource.getRepository(PasswordResetToken);
  private readonly revoked = AppDataSource.getRepository(RevokedToken);

  // Ends one session. Also drops rows for tokens that have expired since.
  async revokeSession(token: string, expiration: Date): Promise<void> {
    await dbCall('revoking session', async () => {
      await this.revoked.delete({ expiration: LessThan(new Date()) });
      await this.revoked.save({
        token: encrypt.hashToken(token),
        expiration,
      });
    });
  }

  isSessionRevoked(token: string): Promise<boolean> {
    return dbCall('checking session', () =>
      this.revoked.existsBy({ token: encrypt.hashToken(token) }),
    );
  }

  // Stores only the hash; the caller keeps the raw token for the email/link.
  save(token: PasswordResetToken): Promise<PasswordResetToken> {
    return dbCall('saving token', () =>
      this.authRepository.save({
        ...token,
        token: encrypt.hashToken(token.token),
      }),
    );
  }

  findByToken(token: string): Promise<PasswordResetToken | null> {
    return dbCall('finding token', () =>
      this.authRepository.findOne({
        where: { token: encrypt.hashToken(token) },
      }),
    );
  }

  // Reset links are single-use: drop every outstanding token for the user.
  async deleteForUser(userId: string): Promise<void> {
    await dbCall('deleting tokens', () =>
      this.authRepository.delete({ userId }),
    );
  }
}
