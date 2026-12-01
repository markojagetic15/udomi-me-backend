import { Injectable } from '@nestjs/common';
import { AppDataSource } from '@config/data-source';
import { PasswordResetToken } from '@domain/auth/PasswordResetToken.entity';
import { dbCall } from '@shared/db-call';
import { encrypt } from '@shared/encrypt';

@Injectable()
export class AuthRepository {
  private readonly authRepository =
    AppDataSource.getRepository(PasswordResetToken);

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
