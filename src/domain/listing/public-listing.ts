import { publicUser } from '../user/public-user';
import type { Listing } from './Listing.entity';

// A listing as anyone may see it: public owner, and nothing about who
// adopted it (adopter_id is only for the follow-up).
export const publicListing = (l: Listing) => {
  const out: Partial<Listing> = { ...l };
  delete out.adopter_id;
  delete out.adopter;
  delete out.followup_sent_at;
  return { ...out, user: publicUser(l.user) };
};
