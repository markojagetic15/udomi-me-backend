import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { User } from '../user/User.entity';
import { Conversation } from './Conversation.entity';

@Entity({ name: 'messages' })
@Index(['conversation', 'created_at'])
export class Message {
  @PrimaryColumn()
  id: string;

  @ManyToOne(() => Conversation, (c) => c.messages, { onDelete: 'CASCADE' })
  conversation: Conversation;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  sender: User;

  // May be '' when the message is only a photo.
  @Column({ type: 'text' })
  body: string;

  // An upload (/api/uploads/<uuid>.webp) sent in the chat.
  @Column({ nullable: true, type: 'text' })
  image_url: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}
