import {
  CreateDateColumn,
  Entity,
  ManyToOne,
  PrimaryColumn,
  Unique,
} from 'typeorm';
import { User } from '../user/User.entity';

// `blocker` no longer receives messages from `blocked`: neither side can
// write in their shared threads, and `blocked` can't start new ones.
@Entity({ name: 'user_blocks' })
@Unique(['blocker', 'blocked'])
export class UserBlock {
  @PrimaryColumn()
  id: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  blocker: User;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  blocked: User;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}
