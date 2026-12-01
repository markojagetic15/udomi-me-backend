import { User } from '@domain/user/User.entity';
import { Listing } from '@domain/listing/Listing.entity';
import { AppDataSource } from '@config/data-source';
import { Injectable } from '@nestjs/common';
import { ILike, In, Raw } from 'typeorm';
import { dbCall, likeEscape } from '@shared/db-call';
import { encrypt } from '@shared/encrypt';

// Exact, case-insensitive email match (not ILIKE — '_' and '%' are wildcards there).
const emailEquals = (email: string) =>
  Raw((alias) => `LOWER(${alias}) = LOWER(:email)`, { email: email.trim() });

@Injectable()
export class UserRepository {
  private readonly userRepository = AppDataSource.getRepository(User);

  findById(id: string, relations?: string[]): Promise<User | null> {
    return dbCall('finding user', () =>
      this.userRepository.findOne({ where: { id }, relations }),
    );
  }

  findByIds(ids: string[]): Promise<User[]> {
    if (!ids.length) return Promise.resolve([]);
    return dbCall('finding users', () =>
      this.userRepository.find({ where: { id: In(ids) } }),
    );
  }

  findByEmail(email: string): Promise<User | null> {
    // Case-insensitive: "Ana@x.com" and "ana@x.com" are the same account.
    return dbCall('finding user', () =>
      this.userRepository.findOne({ where: { email: emailEquals(email) } }),
    );
  }

  async findByVerificationToken(token: string): Promise<User | null> {
    if (!token) return null;
    return dbCall('finding user', () =>
      this.userRepository.findOne({
        where: { verification_token: encrypt.hashToken(token) },
      }),
    );
  }

  findAdmins(adminEmails: string[]): Promise<User[]> {
    return dbCall('finding admins', () =>
      this.userRepository.find({
        where: [
          { role: 'admin' },
          ...adminEmails.map((e) => ({
            email: emailEquals(e),
            is_verified: true,
          })),
        ],
      }),
    );
  }

  // Counts a 2FA code attempt and returns the total in the current window. One
  // statement, so parallel requests can't slip past the limit.
  async countTotpAttempt(id: string, windowMinutes: number): Promise<number> {
    const expired = `(totp_attempts_since IS NULL OR totp_attempts_since < now() - make_interval(mins => :windowMinutes))`;
    const result = await dbCall('counting 2FA attempt', () =>
      this.userRepository
        .createQueryBuilder()
        .update(User)
        .set({
          totp_attempts: () =>
            `CASE WHEN ${expired} THEN 1 ELSE totp_attempts + 1 END`,
          totp_attempts_since: () =>
            `CASE WHEN ${expired} THEN now() ELSE totp_attempts_since END`,
        })
        .where('id = :id', { id })
        .setParameter('windowMinutes', windowMinutes)
        .returning('totp_attempts')
        .execute(),
    );
    return Number(result.raw[0]?.totp_attempts ?? 0);
  }

  // False when this or a later time step was already used (a replayed code).
  async claimTotpStep(id: string, step: number): Promise<boolean> {
    const result = await dbCall('saving 2FA step', () =>
      this.userRepository
        .createQueryBuilder()
        .update(User)
        .set({ totp_last_step: step })
        .where('id = :id', { id })
        .andWhere('(totp_last_step IS NULL OR totp_last_step < :step)', {
          step,
        })
        .execute(),
    );
    return result.affected === 1;
  }

  // Uses up a recovery code; false if it isn't one of the unused ones.
  async claimRecoveryCode(id: string, hash: string): Promise<boolean> {
    const result = await dbCall('using recovery code', () =>
      this.userRepository
        .createQueryBuilder()
        .update(User)
        .set({
          totp_recovery_codes: () => 'totp_recovery_codes - :hash::text',
        })
        .where('id = :id', { id })
        .andWhere('jsonb_exists(totp_recovery_codes, :hash)', { hash })
        .execute(),
    );
    return result.affected === 1;
  }

  findPendingShelters(): Promise<User[]> {
    return dbCall('finding shelters', () =>
      this.userRepository.find({
        where: { shelter_status: 'pending' },
        order: { updated_at: 'ASC' },
      }),
    );
  }

  search(query: string, take: number, skip: number): Promise<[User[], number]> {
    const q = likeEscape(query.trim());
    const where = q
      ? [
          { email: ILike(`%${q}%`) },
          { first_name: ILike(`%${q}%`) },
          { last_name: ILike(`%${q}%`) },
          { shelter_name: ILike(`%${q}%`) },
        ]
      : {};
    return dbCall('searching users', () =>
      this.userRepository.findAndCount({
        where,
        take,
        skip,
        order: { created_at: 'DESC' },
      }),
    );
  }

  // Admin list: users + how many pets they've posted and how many open
  // reports exist against their pets.
  async adminSearch(
    query: string,
    filter: string,
    take: number,
    skip: number,
  ): Promise<
    [{ user: User; listings: number; openReports: number }[], number]
  > {
    const qb = this.userRepository.createQueryBuilder('u');
    const q = likeEscape(query.trim());
    if (q) {
      qb.andWhere(
        '(u.email ILIKE :q OR u.first_name ILIKE :q OR u.last_name ILIKE :q OR u.shelter_name ILIKE :q)',
        { q: `%${q}%` },
      );
    }
    const openReports = (alias: string) =>
      `(SELECT COUNT(*) FROM reports r WHERE r."reportedUserId" = ${alias}.id AND r.status = 'open')`;
    if (filter === 'banned') qb.andWhere('u.is_banned = true');
    if (filter === 'unverified') qb.andWhere('u.is_verified = false');
    if (filter === 'shelters') qb.andWhere(`u.account_type = 'shelter'`);
    if (filter === 'admins') qb.andWhere(`u.role = 'admin'`);
    if (filter === 'reported') qb.andWhere(`${openReports('u')} > 0`);

    const total = await dbCall('counting users', () => qb.getCount());
    qb.addSelect(
      (sub) =>
        sub.select('COUNT(*)').from(Listing, 'cl').where('cl."userId" = u.id'),
      'listings_count',
    )
      .addSelect(openReports('u'), 'open_reports')
      .orderBy('u.created_at', 'DESC')
      .offset(skip)
      .limit(take);
    const { entities, raw } = await dbCall('searching users', () =>
      qb.getRawAndEntities(),
    );
    const byId = new Map(raw.map((r: Record<string, string>) => [r.u_id, r]));
    return [
      entities.map((user) => ({
        user,
        listings: Number(byId.get(user.id)?.listings_count ?? 0),
        openReports: Number(byId.get(user.id)?.open_reports ?? 0),
      })),
      total,
    ];
  }

  // Recipients of an admin broadcast: never banned users or the sender.
  findForBroadcast(audience: string, excludeId: string): Promise<User[]> {
    const qb = this.userRepository
      .createQueryBuilder('u')
      .where('u.is_banned = false')
      .andWhere('u.id <> :excludeId', { excludeId });
    if (audience === 'shelters') {
      qb.andWhere(
        `u.account_type = 'shelter' AND u.shelter_status = 'verified'`,
      );
    }
    if (audience === 'posters') {
      qb.andWhere('EXISTS (SELECT 1 FROM listings l WHERE l."userId" = u.id)');
    }
    return dbCall('finding broadcast recipients', () => qb.getMany());
  }

  count(where: Partial<Record<keyof User, unknown>> = {}): Promise<number> {
    return dbCall('counting users', () =>
      this.userRepository.count({ where: where as object }),
    );
  }

  save(user: Partial<User>): Promise<User> {
    return dbCall('saving user', () => this.userRepository.save(user as User));
  }

  async remove(user: User): Promise<void> {
    await dbCall('removing user', () => this.userRepository.remove(user));
  }
}
