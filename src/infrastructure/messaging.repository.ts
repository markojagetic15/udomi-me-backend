import { AppDataSource } from '@config/data-source';
import { Injectable } from '@nestjs/common';
import { Brackets, In } from 'typeorm';
import { Conversation } from '@domain/messaging/Conversation.entity';
import { Message } from '@domain/messaging/Message.entity';
import { MessageReaction } from '@domain/messaging/MessageReaction.entity';
import { UserBlock } from '@domain/messaging/UserBlock.entity';
import { dbCall } from '@shared/db-call';

@Injectable()
export class MessagingRepository {
  private readonly conversations = AppDataSource.getRepository(Conversation);
  private readonly messages = AppDataSource.getRepository(Message);
  private readonly reactions = AppDataSource.getRepository(MessageReaction);
  private readonly blocks = AppDataSource.getRepository(UserBlock);

  findConversation(id: string): Promise<Conversation | null> {
    return dbCall('finding conversation', () =>
      this.conversations.findOne({
        where: { id },
        relations: ['owner', 'participant', 'listing'],
      }),
    );
  }

  findByListingAndParticipant(listingId: string, participantId: string) {
    return dbCall('finding conversation', () =>
      this.conversations.findOne({
        where: {
          listing: { id: listingId },
          participant: { id: participantId },
        },
        relations: ['owner', 'participant', 'listing'],
      }),
    );
  }

  findSupport(ownerId: string, participantId: string) {
    return dbCall('finding conversation', () =>
      this.conversations.findOne({
        where: {
          is_support: true,
          owner: { id: ownerId },
          participant: { id: participantId },
        },
        relations: ['owner', 'participant', 'listing'],
      }),
    );
  }

  // Everyone who messaged the owner about a listing (adopter candidates).
  findListingParticipants(listingId: string) {
    return dbCall('finding conversations', () =>
      this.conversations.find({
        where: { listing: { id: listingId } },
        relations: ['participant'],
        order: { last_message_at: 'DESC' },
      }),
    );
  }

  findForUser(
    userId: string,
    take: number,
    skip: number,
  ): Promise<[Conversation[], number]> {
    return dbCall('finding conversations', () =>
      this.conversations
        .createQueryBuilder('c')
        .leftJoinAndSelect('c.owner', 'o')
        .leftJoinAndSelect('c.participant', 'p')
        .leftJoinAndSelect('c.listing', 'l')
        .where(
          new Brackets((w) =>
            w.where('o.id = :userId').orWhere('p.id = :userId'),
          ),
        )
        .setParameter('userId', userId)
        .orderBy('c.last_message_at', 'DESC')
        .offset(skip)
        .limit(take)
        .getManyAndCount(),
    );
  }

  // Conversations with a message newer than the user's last read.
  countUnread(userId: string): Promise<number> {
    return dbCall('counting unread', () =>
      this.conversations
        .createQueryBuilder('c')
        .leftJoin('c.owner', 'o')
        .leftJoin('c.participant', 'p')
        .where(
          new Brackets((w) =>
            w
              .where(
                '(o.id = :userId AND (c.owner_last_read_at IS NULL OR c.last_message_at > c.owner_last_read_at))',
              )
              .orWhere(
                '(p.id = :userId AND (c.participant_last_read_at IS NULL OR c.last_message_at > c.participant_last_read_at))',
              ),
          ),
        )
        .setParameter('userId', userId)
        .getCount(),
    );
  }

  // Writes only the given columns: saving a whole loaded conversation could put
  // back values another request has changed since.
  updateConversation(
    id: string,
    changes: Partial<
      Pick<
        Conversation,
        | 'last_message_at'
        | 'last_message_preview'
        | 'owner_last_read_at'
        | 'participant_last_read_at'
      >
    >,
  ) {
    return dbCall('updating conversation', () =>
      this.conversations.update({ id }, changes),
    );
  }

  // Newest `take` messages, oldest-first. With `afterId` (polling) only
  // messages newer than that one, with `beforeId` (history) only older ones —
  // compared in SQL at full microsecond precision; a JS Date round-trip (milliseconds) would re-return it.
  async findMessages(
    conversationId: string,
    take: number,
    afterId?: string,
    beforeId?: string,
  ): Promise<Message[]> {
    const qb = this.messages
      .createQueryBuilder('m')
      .leftJoinAndSelect('m.sender', 's')
      .where('m."conversationId" = :conversationId', { conversationId });
    if (afterId) {
      qb.andWhere(
        'm.created_at > (SELECT x.created_at FROM messages x WHERE x.id = :afterId AND x."conversationId" = :conversationId)',
        { afterId },
      );
    }
    if (beforeId) {
      qb.andWhere(
        'm.created_at < (SELECT y.created_at FROM messages y WHERE y.id = :beforeId AND y."conversationId" = :conversationId)',
        { beforeId },
      );
    }
    const rows = await dbCall('finding messages', () =>
      qb.orderBy('m.created_at', 'DESC').take(take).getMany(),
    );
    return rows.reverse();
  }

  saveConversation(c: Conversation): Promise<Conversation> {
    return dbCall('saving conversation', () => this.conversations.save(c));
  }

  findMessageIn(conversationId: string, messageId: string) {
    return dbCall('finding message', () =>
      this.messages.findOne({
        where: { id: messageId, conversation: { id: conversationId } },
      }),
    );
  }

  findReactions(messageIds: string[]): Promise<MessageReaction[]> {
    if (!messageIds.length) return Promise.resolve([]);
    return dbCall('finding reactions', () =>
      this.reactions.find({
        where: { message: { id: In(messageIds) } },
        relations: ['message', 'user'],
        order: { created_at: 'ASC' },
      }),
    );
  }

  findReaction(messageId: string, userId: string) {
    return dbCall('finding reaction', () =>
      this.reactions.findOne({
        where: { message: { id: messageId }, user: { id: userId } },
      }),
    );
  }

  saveReaction(r: MessageReaction): Promise<MessageReaction> {
    return dbCall('saving reaction', () => this.reactions.save(r));
  }

  deleteReaction(r: MessageReaction) {
    return dbCall('deleting reaction', () => this.reactions.remove(r));
  }

  // Blocks between two users, in either direction.
  findBlocksBetween(a: string, b: string): Promise<UserBlock[]> {
    return dbCall('finding blocks', () =>
      this.blocks.find({
        where: [
          { blocker: { id: a }, blocked: { id: b } },
          { blocker: { id: b }, blocked: { id: a } },
        ],
        relations: ['blocker'],
      }),
    );
  }

  saveBlock(b: UserBlock): Promise<UserBlock> {
    return dbCall('saving block', () => this.blocks.save(b));
  }

  deleteBlocks(blockerId: string, blockedId: string) {
    return dbCall('deleting block', () =>
      this.blocks.delete({
        blocker: { id: blockerId },
        blocked: { id: blockedId },
      }),
    );
  }

  saveMessage(m: Message): Promise<Message> {
    return dbCall('saving message', () => this.messages.save(m));
  }

  // GDPR export: every message the user sent.
  findSentBy(userId: string): Promise<Message[]> {
    return dbCall('finding messages', () =>
      this.messages.find({
        where: { sender: { id: userId } },
        relations: ['conversation'],
        order: { created_at: 'ASC' },
      }),
    );
  }
}
