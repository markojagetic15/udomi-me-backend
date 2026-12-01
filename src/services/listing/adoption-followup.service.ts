import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { displayName } from '@domain/user/public-user';
import { ListingRepository } from '@infrastructure/listing.repository';
import { UserRepository } from '@infrastructure/user.repository';
import { NotificationService } from '../notification/notification.service';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const FOLLOWUP_AFTER_DAYS = 14;
// Adoptions older than this when first seen are skipped, not prompted.
const FOLLOWUP_WINDOW_DAYS = 45;

// Two weeks after an adoption, ask how the pet is doing: the adopter (when
// the owner named one) gets an in-app prompt to send an update + photo;
// otherwise the owner is reminded to add a story if they haven't. In-app
// only — no email. Each listing is prompted once.
@Injectable()
export class AdoptionFollowupService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly listingRepository: ListingRepository,
    private readonly userRepository: UserRepository,
    private readonly notificationService: NotificationService,
  ) {}

  onModuleInit() {
    setTimeout(() => this.run(), 2 * 60_000).unref();
    this.timer = setInterval(() => this.run(), 6 * HOUR);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async run() {
    try {
      const now = Date.now();
      const due = await this.listingRepository.findFollowupsDue(
        new Date(now - FOLLOWUP_WINDOW_DAYS * DAY),
        new Date(now - FOLLOWUP_AFTER_DAYS * DAY),
      );
      for (const l of due) {
        const data = { listing_id: l.id, listing_title: l.title };
        const adopter = l.adopter_id
          ? await this.userRepository.findById(l.adopter_id)
          : null;
        if (adopter && !adopter.is_banned) {
          await this.notificationService.notify(
            adopter,
            'adoption_followup',
            { ...data, from_name: displayName(l.user) },
            false,
          );
        } else if (!l.adoption_story && !l.user.is_banned) {
          await this.notificationService.notify(
            l.user,
            'adoption_story_prompt',
            data,
            false,
          );
        }
        await this.listingRepository.update(l.id, {
          followup_sent_at: new Date(),
        });
      }
    } catch (e) {
      console.error('Adoption follow-up failed:', e);
    }
  }
}
