import {
  Entity,
  Column,
  PrimaryColumn,
  CreateDateColumn,
  UpdateDateColumn,
  OneToMany,
  ManyToMany,
  JoinTable,
} from 'typeorm';
import { Listing } from '../listing/Listing.entity';

@Entity({ name: 'users' })
export class User {
  @PrimaryColumn()
  id: string;

  @Column({ nullable: false })
  first_name: string;

  @Column({ nullable: false })
  last_name: string;

  @Column({ nullable: false, unique: true })
  email: string;

  @Column({ nullable: true, default: '' })
  password: string;

  @Column({ nullable: true, default: false })
  is_verified: boolean;

  // sha256 of the emailed token (encrypt.hashToken), never the token itself.
  @Column({ nullable: true, type: 'text' })
  verification_token: string;

  // Goes into every auth JWT; incremented on password change/reset so all
  // previously issued sessions stop working.
  @Column({ type: 'int', default: 0 })
  token_version: number;

  // Two-factor login with an authenticator app (shared/totp.ts). /me/2fa/setup
  // stores the secret; it only counts once totp_enabled. Required for admins.
  @Column({ nullable: true, type: 'text' })
  totp_secret: string | null;

  @Column({ default: false })
  totp_enabled: boolean;

  // Last accepted time step, so an observed code can't be replayed.
  @Column({ nullable: true, type: 'int' })
  totp_last_step: number | null;

  // sha256 of the unused single-use codes that replace a lost authenticator.
  @Column({ nullable: true, type: 'jsonb' })
  totp_recovery_codes: string[] | null;

  // Code attempts in the current window (per account, whatever the IP).
  @Column({ type: 'int', default: 0 })
  totp_attempts: number;

  @Column({ nullable: true, type: 'timestamptz' })
  totp_attempts_since: Date | null;

  // 'admin' is granted at runtime from ADMIN_EMAILS (see UserService.getMe) or
  // set directly in the DB.
  @Column({ type: 'varchar', default: 'user' })
  role: 'user' | 'admin';

  @Column({ default: false })
  is_banned: boolean;

  @Column({ type: 'varchar', default: 'hr' })
  language: 'hr' | 'en';

  @Column({ default: true })
  email_notifications: boolean;
  @Column({ nullable: true, type: 'text' })
  avatar_url: string | null;

  // Shelter / rescue organisation profile. account_type flips to 'shelter' when
  // the user applies; shelter_status is moderated by an admin.
  @Column({ type: 'varchar', default: 'individual' })
  account_type: 'individual' | 'shelter';

  @Column({ type: 'varchar', default: 'none' })
  shelter_status: 'none' | 'pending' | 'verified' | 'rejected';

  @Column({ nullable: true, type: 'text' })
  shelter_name: string | null;

  // Private; prefills the contact phone on new listings.
  @Column({ nullable: true, type: 'text' })
  phone: string | null;

  @Column({ nullable: true, type: 'text' })
  shelter_description: string | null;

  @Column({ nullable: true, type: 'text' })
  shelter_city: string | null;

  @Column({ nullable: true, type: 'text' })
  shelter_website: string | null;

  @Column({ nullable: true, type: 'text' })
  shelter_phone: string | null;

  // Shown on the verified shelter's public profile. Changing the IBAN alerts
  // the admins (a hijacked account redirecting donations is the risk).
  @Column({ nullable: true, type: 'text' })
  shelter_iban: string | null;

  @Column({ nullable: true, type: 'text' })
  shelter_donation_url: string | null;

  // For the daily posting limit (moderation.ts); outlives the post itself.
  @Column({ nullable: true, type: 'timestamptz' })
  last_adoption_post_at: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at: Date;

  @OneToMany(() => Listing, (listing) => listing.user)
  listings: Listing[];

  @ManyToMany(() => Listing)
  @JoinTable({ name: 'user_favorite_listings' })
  favorite_listings: Listing[];

  @ManyToMany(() => Listing)
  @JoinTable({ name: 'user_interested_listings' })
  interested_listings: Listing[];

  // Strips secrets from every HTTP response (res.json → JSON.stringify calls
  // this), including users nested in listings. Services still read the real
  // fields in memory.
  toJSON() {
    /* eslint-disable @typescript-eslint/no-unused-vars */
    const {
      password,
      verification_token,
      token_version,
      totp_secret,
      totp_last_step,
      totp_recovery_codes,
      totp_attempts,
      totp_attempts_since,
      last_adoption_post_at,
      ...rest
    } = this;
    /* eslint-enable @typescript-eslint/no-unused-vars */
    return rest;
  }
}
