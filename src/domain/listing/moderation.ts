import type { User } from '../user/User.entity';

export type ReviewStatus = 'pending' | 'approved' | 'rejected';
// 'first_listing': the owner has no approved adoption post yet.
// 'selling_words': the text reads like a sale (prices, "prodajem", ...).
export type ReviewReason = 'first_listing' | 'selling_words';

// Private users only; verified shelters and admins are exempt. Adoption
// posts only: lost/found are time-critical and often mention a reward.
export const ACTIVE_ADOPTION_LIMIT = 3;
export const DAILY_ADOPTION_LIMIT = 1;

export const isTrustedPoster = (
  u: Pick<User, 'role' | 'account_type' | 'shelter_status'>,
) =>
  u.role === 'admin' ||
  (u.account_type === 'shelter' && u.shelter_status === 'verified');

// Keep in sync with SELLING_WORDS in the frontend listing form, which warns
// before submit.
const SELLING_WORDS =
  /€|\$|\b(prodajem|prodajemo|prodaja|prodaje|cijena|cijenu|cijene|eura?|kuna|kn|for sale|selling|price)\b/i;

export const looksLikeSale = (...texts: (string | null | undefined)[]) =>
  SELLING_WORDS.test(texts.filter(Boolean).join(' '));
