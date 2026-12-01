import { Column, Entity, PrimaryColumn } from 'typeorm';

// Session tokens ended by logout, kept until they would have expired anyway.
@Entity({ name: 'revoked_tokens' })
export class RevokedToken {
  // sha256 of the JWT (encrypt.hashToken).
  @PrimaryColumn()
  token: string;

  @Column({ type: 'timestamptz' })
  expiration: Date;
}
