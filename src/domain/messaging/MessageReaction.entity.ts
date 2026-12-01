import {
  Column,
  CreateDateColumn,
  Entity,
  ManyToOne,
  PrimaryColumn,
  Unique,
} from 'typeorm';
import { User } from '../user/User.entity';
import { Message } from './Message.entity';

// The fixed set offered in the chat (mirrored in the frontend's
// _entities/messaging/model/reactions.ts).
export const REACTIONS = ['❤️', '👍', '😂', '😮', '😢', '🐾'] as const;
export type Reaction = (typeof REACTIONS)[number];

// One reaction per person per message; reacting again replaces it.
@Entity({ name: 'message_reactions' })
@Unique(['message', 'user'])
export class MessageReaction {
  @PrimaryColumn()
  id: string;

  @ManyToOne(() => Message, { onDelete: 'CASCADE' })
  message: Message;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  user: User;

  @Column({ type: 'varchar', length: 16 })
  emoji: Reaction;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}
