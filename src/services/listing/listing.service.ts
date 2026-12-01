import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import { isPetProfile, Listing } from '@domain/listing/Listing.entity';
import { publicListing } from '@domain/listing/public-listing';
import { User } from '@domain/user/User.entity';
import { publicUser, displayName } from '@domain/user/public-user';
import { MessagingRepository } from '@infrastructure/messaging.repository';
import {
  parseListingFilters,
  parseListingSort,
} from '@domain/listing/listing-filters';
import { UserService, deleteUploadedFiles } from '../user/user.service';
import { NotificationService } from '../notification/notification.service';
import { CreateListingDto } from '@application/dto/listing/create-listing.dto';
import { UpdateListingDto } from '@application/dto/listing/update-listing.dto';
import {
  ACTIVE_ADOPTION_LIMIT,
  DAILY_ADOPTION_LIMIT,
  ReviewReason,
  isTrustedPoster,
  looksLikeSale,
} from '@domain/listing/moderation';
import { Pagination } from '@shared/pagination.helper';
import { queryString } from '@shared/query-string';
import { ListingRepository } from '@infrastructure/listing.repository';
import { UserRepository } from '@infrastructure/user.repository';

type Query = Record<string, string | string[] | undefined>;

const pageOf = (p: Pagination, max = 48) => {
  const take = Math.min(Math.max(p.limit || 12, 1), max);
  const page = Math.max(p.page || 1, 1);
  return { take, page, skip: (page - 1) * take };
};

const withPublicOwner = publicListing;
const OWN_UPLOAD = /^\/api\/uploads\/[0-9a-f-]{36}\.webp$/;

@Injectable()
export class ListingService {
  constructor(
    private readonly userService: UserService,
    private readonly notificationService: NotificationService,
    private readonly listingRepository: ListingRepository,
    private readonly userRepository: UserRepository,
    private readonly messagingRepository: MessagingRepository,
  ) {}

  // Approved, not hidden by an admin, owner not banned.
  private isPublic(listing: Listing) {
    return (
      !listing.is_hidden &&
      listing.review_status === 'approved' &&
      !listing.user?.is_banned
    );
  }

  private validateByType(type: string, body: Partial<CreateListingDto>) {
    if (isPetProfile(type as Listing['listing_type'])) {
      if (!body.date_of_birth)
        throw new BadRequestException(
          'date_of_birth is required for adoption listings',
        );
      return;
    }
    if (!body.address && !body.city) {
      throw new BadRequestException(
        'A location is required for lost/found listings',
      );
    }
  }

  // Private users can't charge for a pet: rehoming here is free, selling
  // isn't allowed (terms + Croatian animal-protection rules).
  private checkFee(user: User, fee: number | null | undefined) {
    if (fee && !isTrustedPoster(user))
      throw new BadRequestException('FEE_NOT_ALLOWED');
  }

  private async checkActiveLimit(user: User) {
    if (isTrustedPoster(user)) return;
    const open = await this.listingRepository.countOpenAdoptions(user.id);
    if (open >= ACTIVE_ADOPTION_LIMIT)
      throw new BadRequestException('LISTING_LIMIT_REACHED');
  }

  private async checkDailyLimit(user: User) {
    if (isTrustedPoster(user)) return;
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const today = await this.listingRepository.countAdoptionsCreatedSince(
      user.id,
      since,
    );
    // The timestamp on the user also covers posts deleted since.
    const postedSince =
      !!user.last_adoption_post_at && user.last_adoption_post_at > since;
    if (today >= DAILY_ADOPTION_LIMIT || postedSince)
      throw new BadRequestException('DAILY_LISTING_LIMIT');
  }

  // Why a private user's adoption post needs an admin first, or null.
  private async reviewReason(
    user: User,
    text: { title?: string; description?: string | null },
  ): Promise<ReviewReason | null> {
    if (isTrustedPoster(user)) return null;
    const approved = await this.listingRepository.count({
      user: { id: user.id },
      listing_type: 'adoption',
      review_status: 'approved',
    });
    if (!approved) return 'first_listing';
    if (looksLikeSale(text.title, text.description)) return 'selling_words';
    return null;
  }

  private notifyAdminsPending(listing: Listing, owner: User) {
    this.notificationService
      .notifyAdmins('listing_pending', {
        listing_id: listing.id,
        listing_title: listing.title,
        from_name: displayName(owner),
      })
      .catch((e) => console.error('Pending listing alert failed:', e));
  }

  // Admins may post as a verified shelter (listings imported from the
  // shelter's own posts). Everyone else posts as themselves.
  private async poster(body: CreateListingDto, token: string) {
    if (!body.on_behalf_of && !body.source_url)
      return this.userService.requireVerified(token);
    await this.userService.requireAdmin(token);
    if (!body.on_behalf_of) return this.userService.getMe(token, []);
    const shelter = await this.userRepository.findById(body.on_behalf_of);
    if (
      !shelter ||
      shelter.is_banned ||
      shelter.account_type !== 'shelter' ||
      shelter.shelter_status !== 'verified'
    )
      throw new BadRequestException('NOT_A_VERIFIED_SHELTER');
    return shelter;
  }

  async createListing(body: CreateListingDto, token: string) {
    const fields = { ...body };
    delete fields.on_behalf_of;
    const user = await this.poster(body, token);
    const type = body.listing_type ?? 'adoption';
    this.validateByType(type, body);
    if (type === 'foster' && !isTrustedPoster(user))
      throw new BadRequestException('FOSTER_SHELTERS_ONLY');
    if (type !== 'adoption') fields.adoption_fee = null;
    this.checkFee(user, fields.adoption_fee);
    if (type === 'adoption') {
      await this.checkActiveLimit(user);
      await this.checkDailyLimit(user);
    }

    const listing = new Listing();
    Object.assign(listing, fields);
    listing.source_url = fields.source_url ?? null;
    listing.id = uuidv4();
    listing.listing_type = type;
    listing.user = { id: user.id } as User;
    listing.is_active = true;
    listing.is_adopted = false;
    listing.is_hidden = false;
    listing.is_urgent = body.is_urgent ?? false;
    listing.event_date = body.event_date ? new Date(body.event_date) : null;
    listing.number_of_interested_users = 0;
    const reason =
      type === 'adoption' ? await this.reviewReason(user, body) : null;
    listing.review_status = reason ? 'pending' : 'approved';
    listing.review_reason = reason;
    listing.rejection_reason = null;

    await this.listingRepository.save(listing);
    if (type === 'adoption' && !isTrustedPoster(user))
      await this.userRepository.save({
        id: user.id,
        last_adoption_post_at: new Date(),
      });

    // Fire-and-forget: alerts shouldn't slow down or fail the publish.
    // Pending posts alert saved searches once an admin approves them.
    if (reason) this.notifyAdminsPending(listing, user);
    else
      this.notificationService
        .notifySavedSearches(listing, user)
        .catch((e) => console.error('Saved search alerts failed:', e));

    return { listing: withPublicOwner({ ...listing, user } as Listing) };
  }

  private async ownListing(id: string, token: string) {
    const user = await this.userService.getMe(token, []);
    const listing = await this.listingRepository.findById(id, ['user']);
    if (!listing) throw new NotFoundException('Listing not found');
    // Admins manage shelter listings too (they may have posted them).
    const adminForShelter =
      user.role === 'admin' && listing.user?.account_type === 'shelter';
    if (listing.user?.id !== user.id && !adminForShelter) {
      throw new ForbiddenException('You can only change your own listings');
    }
    return { user, listing };
  }

  async updateListing(id: string, body: UpdateListingDto, token: string) {
    const { user, listing } = await this.ownListing(id, token);
    this.validateByType(listing.listing_type, {
      ...listing,
      ...body,
    } as Partial<CreateListingDto>);
    if (listing.listing_type !== 'adoption' && body.adoption_fee !== undefined)
      body.adoption_fee = null;
    if (body.adoption_fee !== listing.adoption_fee)
      this.checkFee(user, body.adoption_fee);

    // Editing a rejected post resubmits it; adding selling words to a live
    // one sends it back to the queue.
    let review: Partial<Listing> = {};
    if (listing.listing_type === 'adoption' && !isTrustedPoster(user)) {
      const title = body.title ?? listing.title;
      const description =
        body.description !== undefined ? body.description : listing.description;
      if (listing.review_status === 'rejected') {
        // Rejected posts don't count towards the limit; resubmitting does.
        if (listing.is_active !== false && !listing.is_adopted)
          await this.checkActiveLimit(user);
        review = {
          review_status: 'pending',
          review_reason: looksLikeSale(title, description)
            ? 'selling_words'
            : listing.review_reason,
          rejection_reason: null,
        };
      } else if (
        listing.review_status === 'approved' &&
        looksLikeSale(title, description) &&
        !looksLikeSale(listing.title, listing.description)
      ) {
        review = { review_status: 'pending', review_reason: 'selling_words' };
      }
    }

    const removedImages = body.images
      ? (listing.images ?? []).filter(
          (old) => !body.images!.some((n) => n.id === old.id),
        )
      : [];

    // Photos aren't re-reviewed (that would take a live post offline), but
    // admins hear about new ones on a private user's approved adoption post.
    const newPhotos =
      listing.listing_type === 'adoption' &&
      !isTrustedPoster(user) &&
      listing.review_status === 'approved' &&
      !review.review_status &&
      !!body.images?.some(
        (n) => !(listing.images ?? []).some((old) => old.url === n.url),
      );

    const { event_date, ...rest } = body;
    await this.listingRepository.update(listing.id, {
      ...rest,
      ...review,
      ...(event_date !== undefined
        ? { event_date: event_date ? new Date(event_date) : null }
        : {}),
    });
    await deleteUploadedFiles(removedImages.map((i) => i.url));
    if (review.review_status === 'pending')
      this.notifyAdminsPending({ ...listing, ...body } as Listing, user);
    if (newPhotos)
      this.notificationService
        .notifyAdminsPhotosChanged({
          listing_id: listing.id,
          listing_title: body.title ?? listing.title,
          from_name: displayName(user),
        })
        .catch((e) => console.error('Photo change alert failed:', e));

    const updated = await this.listingRepository.findById(id, ['user']);
    return { listing: withPublicOwner(updated!) };
  }

  async deleteListing(id: string, token: string) {
    const { listing } = await this.ownListing(id, token);
    await this.listingRepository.remove(listing);
    await deleteUploadedFiles((listing.images ?? []).map((i) => i.url));
    return { message: 'Listing deleted' };
  }

  // Owner can pause/resume a listing without deleting it.
  async setActive(id: string, active: boolean, token: string) {
    const { user, listing } = await this.ownListing(id, token);
    if (
      active &&
      listing.is_active === false &&
      listing.listing_type === 'adoption' &&
      !listing.is_adopted &&
      listing.review_status !== 'rejected'
    )
      await this.checkActiveLimit(user);
    listing.is_active = active;
    await this.listingRepository.save(listing);
    return { listing: withPublicOwner(listing) };
  }

  // People who messaged the owner about this pet: who the owner can name as
  // the adopter when marking it adopted.
  async adopterCandidates(id: string, token: string) {
    const { listing } = await this.ownListing(id, token);
    const threads = await this.messagingRepository.findListingParticipants(
      listing.id,
    );
    return {
      candidates: threads
        .filter((c) => c.participant && !c.participant.is_banned)
        .map((c) => publicUser(c.participant)),
    };
  }

  async markAsAdopted(
    id: string,
    token: string,
    story?: string,
    adopterId?: string,
  ) {
    const { listing } = await this.ownListing(id, token);
    if (adopterId) {
      const threads = await this.messagingRepository.findListingParticipants(
        listing.id,
      );
      if (!threads.some((c) => c.participant?.id === adopterId))
        throw new BadRequestException('NOT_A_CANDIDATE');
    }
    listing.is_adopted = true;
    listing.adopted_at = new Date();
    listing.adoption_story = story?.trim() || null;
    listing.adopter_id =
      listing.listing_type === 'adoption' ? (adopterId ?? null) : null;
    listing.followup_sent_at = null;
    await this.listingRepository.save(listing);
    return {
      message: 'Listing marked as adopted',
      listing: withPublicOwner(listing),
    };
  }

  // The adopter's answer to the follow-up: a few words and a photo, shown on
  // the listing and the stories page. Can be edited later.
  async submitAdopterUpdate(
    id: string,
    token: string,
    text: string,
    imageUrl?: string,
  ) {
    const me = await this.userService.getMe(token, []);
    const listing = await this.listingRepository.findById(id, ['user']);
    if (!listing || !listing.is_adopted || listing.adopter_id !== me.id)
      throw new NotFoundException('Listing not found');
    if (imageUrl && !OWN_UPLOAD.test(imageUrl))
      throw new BadRequestException('Invalid image');
    const first = !listing.adopter_update_at;
    const oldImage = listing.adopter_update_image;
    listing.adopter_update = text.trim();
    listing.adopter_update_image = imageUrl ?? null;
    listing.adopter_update_at = new Date();
    await this.listingRepository.save(listing);
    if (oldImage && oldImage !== listing.adopter_update_image)
      await deleteUploadedFiles([oldImage]);
    if (first && listing.user)
      this.notificationService
        .notify(
          listing.user,
          'adopter_update',
          {
            listing_id: listing.id,
            listing_title: listing.title,
            from_name: displayName(me),
          },
          false,
        )
        .catch((e) => console.error('Adopter update alert failed:', e));
    return { listing: withPublicOwner(listing) };
  }

  async updateAdoptionStory(id: string, token: string, story?: string) {
    const { listing } = await this.ownListing(id, token);
    if (!listing.is_adopted)
      throw new BadRequestException('Listing is not adopted yet');
    listing.adoption_story = story?.trim() || null;
    await this.listingRepository.save(listing);
    return { listing: withPublicOwner(listing) };
  }

  async getMyListings(
    token: string,
    pagination: Pagination,
    query: { search?: string },
  ) {
    const me = await this.userService.getMe(token, []);
    const { take, page, skip } = pageOf(pagination);
    const [listings, total] = await this.listingRepository.findByOwner(
      me.id,
      take,
      skip,
      queryString(query.search),
    );
    return {
      listings,
      meta: { total, page, take, totalPages: Math.ceil(total / take) },
    };
  }

  async getAllListings(pagination: Pagination, query: Query) {
    const filters = parseListingFilters(query);
    const sort = parseListingSort(query);
    const { take, page, skip } = pageOf(pagination);
    const [listings, total] = await this.listingRepository.search(
      filters,
      sort,
      take,
      skip,
    );
    return {
      listings: listings.map(withPublicOwner),
      meta: { total, page, take, totalPages: Math.ceil(total / take) },
    };
  }

  async getAdoptedListings(pagination: Pagination) {
    const { take, page, skip } = pageOf(pagination);
    const [listings, total] = await this.listingRepository.findAdopted(
      take,
      skip,
    );
    return {
      listings: listings.map(withPublicOwner),
      meta: { total, page, take, totalPages: Math.ceil(total / take) },
    };
  }

  // Hidden, paused and not-yet-approved listings are only visible to their
  // owner and admins.
  async getListingById(id: string, token?: string) {
    const listing = await this.listingRepository.findById(id, ['user']);
    if (!listing) throw new NotFoundException('Listing not found');

    const restricted =
      listing.is_hidden ||
      listing.review_status !== 'approved' ||
      listing.is_active === false ||
      listing.user?.is_banned;
    // Only looked up when it matters: restricted listings, and adopted ones
    // (the adopter sees the follow-up form).
    const me =
      restricted || listing.adopter_id
        ? await this.userService.getMeOptional(token)
        : null;
    if (restricted) {
      const allowed = me && (me.id === listing.user?.id || me.role === 'admin');
      if (!allowed) throw new NotFoundException('Listing not found');
    }
    return {
      listing: {
        ...withPublicOwner(listing),
        viewer_is_adopter: !!me && me.id === listing.adopter_id,
      },
    };
  }

  async favoriteListing(id: string, token: string) {
    const user = await this.userService.getMe(token, ['favorite_listings']);
    const listing = await this.listingRepository.findById(id, ['user']);
    if (!listing) throw new NotFoundException('Listing not found');

    const isFavorited = user.favorite_listings.some((l) => l.id === listing.id);
    // Removing is always allowed; adding only what the caller can see.
    const canSee =
      this.isPublic(listing) ||
      listing.user?.id === user.id ||
      user.role === 'admin';
    if (!isFavorited && !canSee)
      throw new NotFoundException('Listing not found');
    user.favorite_listings = isFavorited
      ? user.favorite_listings.filter((l) => l.id !== listing.id)
      : [...user.favorite_listings, listing];
    await this.userRepository.save(user);

    return {
      message: isFavorited ? 'Listing unfavorited' : 'Listing favorited',
      isFavorited: !isFavorited,
    };
  }

  async showInterest(id: string, token: string) {
    const user = await this.userService.getMe(token, ['interested_listings']);
    const listing = await this.listingRepository.findById(id, ['user']);
    if (!listing) throw new NotFoundException('Listing not found');
    if (listing.user.id === user.id) {
      throw new ForbiddenException(
        'You cannot show interest in your own listing',
      );
    }

    const isInterested = user.interested_listings.some(
      (l) => l.id === listing.id,
    );
    if (
      !isInterested &&
      (!this.isPublic(listing) ||
        listing.is_active === false ||
        listing.is_adopted)
    )
      throw new NotFoundException('Listing not found');
    if (isInterested) {
      user.interested_listings = user.interested_listings.filter(
        (l) => l.id !== listing.id,
      );
      listing.number_of_interested_users = Math.max(
        0,
        (listing.number_of_interested_users || 0) - 1,
      );
    } else {
      user.interested_listings.push(listing);
      listing.number_of_interested_users =
        (listing.number_of_interested_users || 0) + 1;
    }

    await this.userRepository.save(user);
    await this.listingRepository.update(listing.id, {
      number_of_interested_users: listing.number_of_interested_users,
    });

    if (!isInterested) {
      await this.notificationService.notify(
        listing.user,
        'interest',
        {
          listing_id: listing.id,
          listing_title: listing.title,
          from_name: displayName(user),
          count: listing.number_of_interested_users,
        },
        true,
        `interest:${listing.id}:${user.id}`,
      );
    }

    return {
      message: isInterested ? 'Interest removed' : 'Interest shown',
      isInterested: !isInterested,
      number_of_interested_users: listing.number_of_interested_users,
    };
  }
}
