import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import {
  AdoptionApplication,
  Conversation,
} from '@domain/messaging/Conversation.entity';
import { Message } from '@domain/messaging/Message.entity';
import {
  MessageReaction,
  Reaction,
} from '@domain/messaging/MessageReaction.entity';
import { User } from '@domain/user/User.entity';
import { UserBlock } from '@domain/messaging/UserBlock.entity';
import { isPetProfile } from '@domain/listing/Listing.entity';
import { existsSync } from 'fs';
import { basename, join } from 'path';
import { UPLOAD_DIR } from '@shared/upload-dir';
import { publicUser } from '@domain/user/public-user';
import { MessagingRepository } from '@infrastructure/messaging.repository';
import { ListingRepository } from '@infrastructure/listing.repository';
import { ReportRepository } from '@infrastructure/report.repository';
import { AdoptionApplicationDto } from '@application/dto/messaging/messaging.dto';
import { Pagination } from '@shared/pagination.helper';
import { UserService } from '../user/user.service';
import { NotificationService } from '../notification/notification.service';

const preview = (body: string, image?: string | null) => {
  const text = body.length > 140 ? `${body.slice(0, 137)}…` : body;
  return image ? `📷 ${text}`.trim() : text;
};

// `seen`: the other side has opened the thread since this message (only
// meaningful on your own messages).
const toChatMessage = (
  m: Message,
  me: User,
  reactions: MessageReaction[] = [],
  otherReadAt: Date | null = null,
) => ({
  id: m.id,
  body: m.body,
  image_url: m.image_url ?? null,
  created_at: m.created_at,
  sender_id: m.sender.id,
  mine: m.sender.id === me.id,
  seen: !!otherReadAt && otherReadAt >= m.created_at,
  reactions: reactions.map((r) => ({
    emoji: r.emoji,
    mine: r.user.id === me.id,
  })),
});

@Injectable()
export class MessagingService {
  constructor(
    private readonly userService: UserService,
    private readonly notificationService: NotificationService,
    private readonly messagingRepository: MessagingRepository,
    private readonly listingRepository: ListingRepository,
    private readonly reportRepository: ReportRepository,
  ) {}

  private async participantConversation(id: string, me: User) {
    const c = await this.messagingRepository.findConversation(id);
    if (!c || (c.owner.id !== me.id && c.participant.id !== me.id)) {
      throw new NotFoundException('Conversation not found');
    }
    return c;
  }

  private summarize(c: Conversation, me: User) {
    const isOwner = c.owner.id === me.id;
    const other = isOwner ? c.participant : c.owner;
    const myLastRead = isOwner
      ? c.owner_last_read_at
      : c.participant_last_read_at;
    const firstImage = [...(c.listing?.images ?? [])].sort(
      (a, b) => a.position - b.position,
    )[0];
    return {
      id: c.id,
      role: isOwner ? 'owner' : 'participant',
      is_support: c.is_support,
      other: publicUser(other),
      other_banned: other.is_banned,
      listing: c.listing && {
        id: c.listing.id,
        title: c.listing.title,
        image: firstImage?.url ?? null,
        listing_type: c.listing.listing_type,
        is_adopted: c.listing.is_adopted,
      },
      application: c.application,
      last_message_at: c.last_message_at,
      last_message_preview: c.last_message_preview,
      unread: !myLastRead || c.last_message_at > myLastRead,
    };
  }

  async list(token: string, pagination: Pagination) {
    const me = await this.userService.getMe(token, []);
    const take = Math.min(pagination.limit || 20, 50);
    const page = pagination.page || 1;
    const [conversations, total] = await this.messagingRepository.findForUser(
      me.id,
      take,
      (page - 1) * take,
    );
    return {
      conversations: conversations.map((c) => this.summarize(c, me)),
      meta: { total, page, take, totalPages: Math.ceil(total / take) },
    };
  }

  async unreadCount(token: string) {
    const me = await this.userService.getMe(token, []);
    return { count: await this.messagingRepository.countUnread(me.id) };
  }

  // Single thread, plus trust signals about the other person so both sides
  // can judge who they're talking to (not shown in the list: per-row queries).
  async get(token: string, id: string) {
    const me = await this.userService.getMe(token, []);
    const c = await this.participantConversation(id, me);
    const other = c.owner.id === me.id ? c.participant : c.owner;
    const [rehomed, activePets, upheldReports] = await Promise.all([
      this.listingRepository.count({
        user: { id: other.id },
        is_adopted: true,
        is_hidden: false,
      }),
      this.listingRepository
        .search({}, 'newest', 1, 0, other.id)
        .then(([, n]) => n),
      this.reportRepository.countUpheldAgainst(other.id),
    ]);
    const blocks = await this.messagingRepository.findBlocksBetween(
      me.id,
      other.id,
    );
    return {
      ...this.summarize(c, me),
      // 'me' = I blocked them (I can unblock); 'other' = they blocked me.
      blocked: blocks.some((b) => b.blocker.id === me.id)
        ? 'me'
        : blocks.length
          ? 'other'
          : null,
      other_trust: {
        member_since: other.created_at,
        email_verified: !!other.is_verified,
        google_account: !other.password,
        pets_rehomed: rehomed,
        active_pets: activePets,
        upheld_reports: upheldReports,
      },
    };
  }

  // Returns the latest messages (or those after message id `after`, for
  // polling, or the page before message id `before`, for history) and marks the conversation read for the caller.
  async messages(token: string, id: string, after?: string, before?: string) {
    const me = await this.userService.getMe(token, []);
    const c = await this.participantConversation(id, me);
    if (after && !/^[0-9a-f-]{36}$/.test(after)) {
      throw new BadRequestException('Invalid after');
    }
    if (before && !/^[0-9a-f-]{36}$/.test(before)) {
      throw new BadRequestException('Invalid before');
    }

    const messages = await this.messagingRepository.findMessages(
      c.id,
      100,
      after,
      before,
    );

    const reactions = await this.messagingRepository.findReactions(
      messages.map((m) => m.id),
    );

    const isOwner = c.owner.id === me.id;
    const otherReadAt = isOwner
      ? c.participant_last_read_at
      : c.owner_last_read_at;
    const now = new Date();
    await this.messagingRepository.updateConversation(
      c.id,
      isOwner ? { owner_last_read_at: now } : { participant_last_read_at: now },
    );
    await this.notificationService.markConversationRead(me.id, c.id);

    return messages.map((m) =>
      toChatMessage(
        m,
        me,
        reactions.filter((r) => r.message.id === m.id),
        otherReadAt,
      ),
    );
  }

  // Team threads can't be blocked (in either direction): a block must never
  // stop the admins from reaching a user.
  private async checkNotBlocked(me: User, other: User, c?: Conversation) {
    if (c?.is_support) return;
    const blocks = await this.messagingRepository.findBlocksBetween(
      me.id,
      other.id,
    );
    if (blocks.length) throw new ForbiddenException('BLOCKED');
  }

  // Block/unblock the other person in a thread. Blocking stops messages and
  // reactions both ways in every shared thread, and stops them contacting
  // you about other pets. Silent: they only find out when they try to write.
  async setBlocked(token: string, id: string, blocked: boolean) {
    const me = await this.userService.getMe(token, []);
    const c = await this.participantConversation(id, me);
    if (c.is_support) throw new BadRequestException('CANNOT_BLOCK');
    const other = c.owner.id === me.id ? c.participant : c.owner;
    if (blocked) {
      const existing = await this.messagingRepository.findBlocksBetween(
        me.id,
        other.id,
      );
      if (!existing.some((b) => b.blocker.id === me.id)) {
        const b = new UserBlock();
        b.id = uuidv4();
        b.blocker = { id: me.id } as User;
        b.blocked = { id: other.id } as User;
        await this.messagingRepository.saveBlock(b);
      }
    } else {
      await this.messagingRepository.deleteBlocks(me.id, other.id);
    }
    return { blocked };
  }

  // Sets (or with null clears) the caller's reaction to a message. Quiet like
  // messages: no notification, and it doesn't make the thread unread.
  async react(
    token: string,
    id: string,
    messageId: string,
    emoji: Reaction | null,
  ) {
    const me = await this.userService.requireVerified(token);
    const c = await this.participantConversation(id, me);
    const message = await this.messagingRepository.findMessageIn(
      c.id,
      messageId,
    );
    if (!message) throw new NotFoundException('Message not found');
    await this.checkNotBlocked(
      me,
      c.owner.id === me.id ? c.participant : c.owner,
      c,
    );

    const existing = await this.messagingRepository.findReaction(
      message.id,
      me.id,
    );
    if (!emoji) {
      if (existing) await this.messagingRepository.deleteReaction(existing);
    } else if (existing) {
      existing.emoji = emoji;
      await this.messagingRepository.saveReaction(existing);
    } else {
      const r = new MessageReaction();
      r.id = uuidv4();
      r.message = { id: message.id } as Message;
      r.user = { id: me.id } as User;
      r.emoji = emoji;
      await this.messagingRepository.saveReaction(r);
    }

    const reactions = await this.messagingRepository.findReactions([
      message.id,
    ]);
    return reactions.map((r) => ({
      emoji: r.emoji,
      mine: r.user.id === me.id,
    }));
  }

  // First contact about a listing: reuses the existing thread if there is one.
  async start(
    token: string,
    listingId: string,
    body: string,
    application?: AdoptionApplicationDto,
  ) {
    const me = await this.userService.requireVerified(token);
    const listing = await this.listingRepository.findById(listingId, ['user']);
    if (
      !listing ||
      listing.is_hidden ||
      listing.review_status !== 'approved' ||
      listing.user?.is_banned
    ) {
      throw new NotFoundException('Listing not found');
    }
    if (listing.user.id === me.id) {
      throw new BadRequestException('You cannot message yourself');
    }
    await this.checkNotBlocked(me, listing.user);
    // Before any thread is created, or a blank message would leave it empty.
    if (!body.trim()) throw new BadRequestException('Message is empty');

    let c = await this.messagingRepository.findByListingAndParticipant(
      listing.id,
      me.id,
    );
    // Adoption enquiries open with the questionnaire, so the owner has
    // something to go on beyond a one-line message.
    const isAdoption = isPetProfile(listing.listing_type);
    if (isAdoption && !c?.application && !application) {
      throw new BadRequestException('APPLICATION_REQUIRED');
    }
    const filed: AdoptionApplication | null =
      isAdoption && application
        ? {
            housing: application.housing,
            has_yard: application.has_yard,
            renting: application.renting,
            ...(application.renting
              ? { landlord_ok: !!application.landlord_ok }
              : {}),
            has_children: application.has_children,
            other_pets: application.other_pets?.trim() || undefined,
            experience: application.experience?.trim() || undefined,
            hours_alone: application.hours_alone,
            submitted_at: new Date().toISOString(),
          }
        : null;
    if (c && filed && !c.application) {
      c.application = filed;
      c = await this.messagingRepository.saveConversation(c);
    }
    if (!c) {
      c = new Conversation();
      c.id = uuidv4();
      c.listing = listing;
      c.owner = listing.user;
      c.participant = me;
      c.application = filed;
      c.last_message_at = new Date();
      c = await this.messagingRepository.saveConversation(c);
    }
    await this.post(c, me, body);
    return { id: c.id };
  }

  async send(token: string, id: string, body: string, imageUrl?: string) {
    const me = await this.userService.requireVerified(token);
    const c = await this.participantConversation(id, me);
    if (imageUrl && !existsSync(join(UPLOAD_DIR, basename(imageUrl))))
      throw new BadRequestException('Invalid image');
    const message = await this.post(c, me, body, imageUrl);
    message.sender = me;
    return toChatMessage(message, me);
  }

  // Admin -> user message "from the Udomi me team": reuses this admin's
  // support thread with the user, or starts one (no listing attached).
  async sendAsTeam(admin: User, recipient: User, body: string) {
    let c = await this.messagingRepository.findSupport(admin.id, recipient.id);
    if (!c) {
      c = new Conversation();
      c.id = uuidv4();
      c.listing = null;
      c.owner = admin;
      c.participant = recipient;
      c.is_support = true;
      c.last_message_at = new Date();
      c = await this.messagingRepository.saveConversation(c);
    }
    await this.post(c, admin, body);
    return c;
  }

  // No notification or email: the recipient sees the unread badge on the
  // messages icon (driven by the conversation's last_read_at).
  private async post(
    c: Conversation,
    me: User,
    rawBody: string,
    imageUrl?: string,
  ) {
    const body = rawBody.trim();
    if (!body && !imageUrl) throw new BadRequestException('Message is empty');

    const isOwner = c.owner.id === me.id;
    const recipient = isOwner ? c.participant : c.owner;
    if (recipient.is_banned)
      throw new ForbiddenException('This user is no longer available');
    await this.checkNotBlocked(me, recipient, c);

    const m = new Message();
    m.id = uuidv4();
    m.conversation = { id: c.id } as Conversation;
    m.sender = { id: me.id } as User;
    m.body = body;
    m.image_url = imageUrl ?? null;
    const saved = await this.messagingRepository.saveMessage(m);

    await this.messagingRepository.updateConversation(c.id, {
      last_message_at: saved.created_at,
      last_message_preview: preview(body, imageUrl),
      ...(isOwner
        ? { owner_last_read_at: saved.created_at }
        : { participant_last_read_at: saved.created_at }),
    });

    return saved;
  }
}
