# CLAUDE.md — Udomi Me Backend

REST API for Udomi Me, a free pet-adoption platform. NestJS 10 + TypeORM 0.3 + PostgreSQL. See `ARCHITECTURE.md` for the full reference (entities, every endpoint, auth sequence, deployment). This file is the short version loaded every session.

## Tech Stack

| Concern | Library |
|---|---|
| Framework | NestJS 10 (Express platform) |
| ORM | TypeORM 0.3 — `synchronize: true`, **no migrations** |
| DB | PostgreSQL |
| Auth | Hand-rolled JWT in an httpOnly `token` cookie (SameSite=Lax), resolved only via `UserService.getMe` |
| OAuth | Google (`passport-google-oauth20`) |
| Email | `@nestjs-modules/mailer` (nodemailer SMTP + handlebars). `shared/mail.config.ts` (transport), `shared/mail-templates/email.hbs` (layout, copied to `dist` via `nest-cli.json` assets), `shared/mail.service.ts` (`send()`, HTML + plain text, no-op until `SMTP_HOST` + `MAIL_FROM` + `SMTP_USER`/`SMTP_PASS` are set); copy in `services/notification/email-copy.ts` (hr + en) |
| Image storage | Local disk: `POST /api/upload` (`application/controllers/resource/`) re-encodes to WebP ≤1600px with `sharp`, writes to `UPLOAD_DIR` (bind mount `udomi-me/backend/uploads`), served at `/api/uploads/*`. Orphans swept daily (`services/maintenance`). Backed up nightly by `/var/www/backup`. |
| Rate limiting | `@nestjs/throttler` global 300/min/IP, tighter `@Throttle` on auth, messaging, reports, uploads (in-memory — resets on restart) |
| Monitoring | Sentry (`shared/sentry.ts`), only when `SENTRY_DSN` is set; 5xx only, no PII |
| Validation | class-validator, global `ValidationPipe({ whitelist: true, transform: true })` — **undecorated body fields are stripped**, so every DTO field needs a decorator |
| Password hashing | bcrypt, 12 rounds |

## Commands

```bash
npm install
docker-compose up -d        # local Postgres on localhost:5433
npm run start:dev           # hot reload, port from PORT env (default 8080)
npm run lint                # eslint --fix (prettier enforced)
npx tsc --noEmit -p tsconfig.json
npm run build && npm run start:prod
```

All routes are globally prefixed `/api` (set in `main.ts`).

## Env

```
DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME   # read by src/config/data-source.ts
JWT_SECRET
FRONTEND_URL                                      # CORS, email links, OAuth redirect
GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_CALLBACK_URL
SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS       # email (any SMTP; production = Mailjet in-v3.mailjet.com:587, user = API key, pass = secret key)
MAIL_FROM, MAIL_REPLY_TO                          # SMTP_HOST + MAIL_FROM + SMTP_USER/SMTP_PASS turn email ON (and email-verification enforcement); SMTP_NO_AUTH=true for local catchers
ADMIN_EMAILS                                      # comma-separated; these accounts get role=admin
SENTRY_DSN                                        # optional
ANTHROPIC_API_KEY                                 # optional; admin "import from post" (503 IMPORT_NOT_CONFIGURED without it)
UPLOAD_DIR                                        # optional, default ./uploads
FRONTEND_INTERNAL_URL                             # optional, default http://udomi-frontend (share previews)
PORT, NODE_ENV
```

## Features (2026-10-27 rebuild)

Listings have `listing_type` adoption/lost/found, health/temperament flags, fee, city/lat/lng, adoption story. Browse filters (`domain/listing/listing-filters.ts`) are applied in SQL by `ListingRepository.search` **and** in memory by `matchesFilters` for saved-search alerts — keep both in sync. Other modules: messaging (`conversations`/`messages`, polling), notifications + saved searches, reports + admin moderation (`/api/admin/*`: stats, reports, all users with filters/counts + detail + ban/delete, all listings in any state + detail + hide/delete, shelters, team messages — `POST /admin/users/:id/message` and `POST /admin/broadcast` (audience all/posters/shelters) post into each user's inbox as an `is_support` conversation shown as "Udomi me tim"; no message (user or team) sends a notification or email; the recipient just gets the unread badge on the messages icon — and an `admin_actions` audit log written by every admin action — admins and the caller themselves can't be banned/deleted; user delete requires `confirm_email`), verified shelters (`/api/me/shelter`, public `GET /api/users/:id`), success stories (`GET /api/listings/adopted`), GDPR export/delete (`GET/DELETE /api/me`), per-listing Open Graph pages (`/api/share/animal/:id`, nginx rewrites `/animal/:id` there) and 1200×630 JPEG previews (`/api/og/:id.jpg`).

**Moderation & trust (2026-10-28)** — rules in `domain/listing/moderation.ts`. Listings have `review_status` (pending/approved/rejected; only approved is public — every public query/visibility check filters on it). A private user's adoption post is `pending` until an admin approves it (`POST /api/admin/listings/:id/review {approve, reason?}`, queue = `GET /api/admin/listings?status=pending`) when they have no approved adoption post yet (`first_listing`) or the text matches the selling-words regex (`selling_words`, mirrored in the frontend form). Editing a rejected post resubmits it; adding selling words to a live one re-queues it. Private users: max 3 open adoption posts, 1 new per 24 h, no `adoption_fee` (`FEE_NOT_ALLOWED`). Verified shelters and admins are exempt; lost/found posts skip all of this. Admins are notified (`listing_pending`), owners get `listing_approved`/`listing_rejected`; saved-search alerts fire on approval. First contact about an adoption listing must include the `application` questionnaire (stored on the conversation, `APPLICATION_REQUIRED` otherwise); `GET /api/conversations/:id` adds `other_trust` (member since, email verified, pets rehomed, active pets, upheld reports). `GET /api/reset-password/check?token=` validates a reset link before the form is shown.

**Team-run shelters (2026-10-29)** — admins open verified shelter accounts with no password (`POST /api/admin/shelters`) and get a 14-day set-password link (a `password_reset_tokens` row, same `/reset-password` page; `POST /api/admin/shelters/:id/invite` reissues it; optionally emailed via `emailCopy.shelterInvite`). Passwordless shelters get `PASSWORD_NOT_SET` on login and may use forgot-password. Admins can create listings with `on_behalf_of: <verified shelter id>` (+ `source_url`), and `ownListing` lets admins edit/pause/adopt/delete any shelter-owned listing. `POST /api/admin/import/listing {text, image_urls}` (`services/import/listing-import.service.ts`) asks Claude (`claude-opus-5-5`, structured output, server-side fallbacks) to turn a pasted shelter post + already-uploaded photos into form fields; nothing is saved until the admin submits the form.

**Message reactions & seen (2026-10-29)** — `message_reactions` (one per user per message, fixed set `REACTIONS` in `MessageReaction.entity.ts`, mirrored in the frontend). `PUT /api/conversations/:id/messages/:messageId/reaction {emoji | null}` sets/clears; no notification, doesn't mark the thread unread. `GET …/messages` items carry `reactions: [{emoji, mine}]` and `seen` (the other side's `*_last_read_at` ≥ `created_at`); the response stays a plain array (the client re-polls the latest 100 every 5 s, which is how reactions/seen propagate).

**Foster, chat photos, blocking, shelter donations, adoption follow-up (2026-10-30)**
- `listing_type` `foster` (privremeni smještaj): verified shelters/admins only (`FOSTER_SHELTERS_ONLY`), never a fee, otherwise the adoption profile rules (`isPetProfile()` in `Listing.entity.ts`: birth date, questionnaire on first contact). Excluded from stories; `is_adopted` = "placed".
- Messages may carry `image_url` (our own upload, must exist on disk) with an empty `body`; preview gets a 📷. `user_blocks` (`POST`/`DELETE /api/conversations/:id/block`): either direction stops messages, reactions and new threads (`BLOCKED`); team (`is_support`) threads can't be blocked. `GET /api/conversations/:id` has `blocked: 'me' | 'other' | null`.
- Shelters' `shelter_iban` (mod-97 checked, stored compact; `INVALID_IBAN`) and `shelter_donation_url`, set in `PUT /api/me/shelter` or by admins via `PUT /api/admin/shelters/:id/donations`; public on verified shelters. A verified shelter changing its IBAN notifies admins (`shelter_donation_changed`).
- Adoption follow-up: `POST /listings/:id/adopt {adopter_id}` (must be someone who messaged about it — `GET /listings/:id/adopters`). `AdoptionFollowupService` (every 6 h) prompts adoptions 14–45 days old once (`followup_sent_at`): the adopter gets `adoption_followup`, else the owner gets `adoption_story_prompt` if there's no story. In-app only, no email — the owner explicitly didn't want more emails. The adopter answers with `PUT /listings/:id/adopter-update {text, image_url}` (owner gets `adopter_update`). `adopter_id` is never public: listings go out through `publicListing()` (`domain/listing/public-listing.ts`); the detail adds `viewer_is_adopter`.
- Upload cleanup also keeps `messages.image_url` and `listings.adopter_update_image`; account deletion removes the user's chat photos.

**Auth hardening (2026-10-31)**
- bcrypt uses the async `hash`/`compare`. The sync versions blocked the event loop for about 250 ms per login.
- Emailed one-time tokens (verification, password reset, shelter invite) are stored as SHA-256 (`encrypt.hashToken`). `AuthRepository.save/findByToken` and `UserRepository.findByVerificationToken` hash for the caller, so callers keep handling the raw token.
- `users.token_version` goes into every JWT as `v`. `getMe` rejects a mismatch (tokens without `v` count as 0). Changing the password bumps it and re-issues this session's cookie; a password reset or enabling 2FA bumps it, so every other session is logged out.
- Two-factor login (TOTP, `shared/totp.ts`, RFC 6238, no dependency): `POST /me/2fa/setup` returns `{secret, otpauth_url}`, `POST /me/2fa/enable|disable {code}`. With `totp_enabled`, `/login` and the Google callback set only a 5-min httpOnly `mfa` cookie (a JWT signed with `JWT_SECRET + ':mfa'`, so it never works as a session). `/login` returns `{mfa_required: true}`, Google redirects to `/login?mfa=1`, and `POST /login/2fa {code}` sets the real cookie. `totp_last_step` refuses replayed codes. `requireAdmin` throws `ADMIN_2FA_REQUIRED` until the admin has 2FA on. `toJSON()` also strips `token_version`, `totp_secret` and `totp_last_step`.

**Auth and messaging fixes (2026-12-01)**
- Google sign-in to an *unverified* account clears its password, 2FA and reset links and bumps `token_version` (whoever created it never proved they own the address).
- `ADMIN_EMAILS` grants admin only to verified accounts; `/me/2fa/setup` needs a verified email once email is on.
- 2FA recovery codes: `/me/2fa/enable` returns 10 single-use `recovery_codes`; `/login/2fa` and `/me/2fa/disable` accept one; `POST /me/2fa/recovery-codes {code}` replaces the set. 5 code attempts per account per 15 min (`TOO_MANY_2FA_ATTEMPTS`, 429).
- TOTP secrets are AES-GCM encrypted (`shared/secret-box.ts`, key derived from `JWT_SECRET`, so rotating it breaks authenticator codes; recovery codes keep working).
- Session JWTs live 7 days (same as the cookie); logout revokes that token (`revoked_tokens`).
- `GET /conversations/:id/messages?before=<messageId>` pages back through history. Update conversations with `updateConversation` (named columns), not by saving a loaded entity.

**Backend review fixes (2026-12-01)** (Node 22)
- Never delete an upload just because one record used it: `deleteUploadedFiles` skips files still referenced anywhere (`shared/upload-refs.ts`; add new upload columns there). Uploads are checked by their first bytes (JPEG/PNG/GIF/WebP/HEIC/AVIF).
- Interest notifies the owner once per (listing, user). Adding interest/favorite needs a visible listing.
- Reports survive listing deletion (`listing` null; `listing_title` and `reported_user` copied); admin delete resolves its open reports.
- `users.last_adoption_post_at` keeps the daily limit after deletion; resubmitting a rejected post checks the open-post limit.
- A private user adding a photo to an approved adoption post notifies admins (`listing_photos_changed`, in-app only, one unread per listing); the post stays live.
- `PUT /listings/:id`: "" or null clears optional fields; title, description, images, category, gender can't be null.
- Query strings go through `shared/query-string.ts` (repeated params arrive as arrays).

Public user data always goes through `domain/user/public-user.ts` (`publicUser()` — first name + last initial, never email). `User.toJSON()` strips password/verification_token — return entity instances (use `Object.assign`, not spread, when adding fields).

## Folder structure — what goes where

| Layer | Path | Contains |
|---|---|---|
| Entities | `src/domain/<area>/*.entity.ts` | TypeORM entities only |
| HTTP | `src/application/controllers/<area>/*.controller.ts` | Routes, no business logic |
| DTOs | `src/application/dto/<area>/*.dto.ts` | class-validator request shapes |
| Business logic | `src/services/<area>/*.service.ts` | Everything — including manual auth checks |
| Persistence | `src/infrastructure/*.repository.ts` | Thin wrappers over `AppDataSource.getRepository(Entity)` |
| Cross-cutting | `src/shared/` | `auth.guard.ts`, `cookie.helper.ts`, `encrypt.ts`, `pagination.helper.ts` |
| Wiring | `src/app.module.ts` | Single flat module — everything registered here, no feature modules |

Path aliases: `@application/*`, `@domain/*`, `@services/*`, `@infrastructure/*`, `@shared/*`, `@config/*` (see `tsconfig.json`).

## API caching (2026-10-31)

`main.ts` sets `Cache-Control: no-store` on every `/api` response except `/api/uploads/*`. Without it Chrome served a stale `/me` 200 from cache on Back, so a logged-out user looked logged in until refresh. Keep it for anything per-user.

## Fixed 2026-10-27 (previously critical gotchas — kept here so the history isn't lost)

- **JWT signature verification.** `UserService.getMe()` and `AuthService.changePassword()` used to call `jwt.decode(token)` (no signature check). Both now call the new `encrypt.verifyToken()` (`shared/encrypt.ts`, wraps `jwt.verify`) and reject with 401 on an invalid/expired/tampered token. The dead `@UseGuards(JwtAuthGuard)` decorators on service methods (never functional — Nest guards only apply to controllers) were removed; `JwtAuthGuard` itself is still unused but is a correctly-implemented, header-based guard kept for future use.
- **`PUT /listings/:id` had no auth/ownership check.** It now reads the `token` cookie and requires `listing.user.id === me.id`, matching the pattern already used by `DELETE`/`adopt`.
- **Google OAuth callback URL was hardcoded** to `http://localhost:9000/...`. Now reads `GOOGLE_CALLBACK_URL` (falls back to `http://localhost:${PORT}/api/auth/google/callback` for local dev). Set `GOOGLE_CALLBACK_URL` in production to the real public URL registered in Google Cloud Console.
- **docker-compose env mismatch**: root `docker-compose.yml` was passing an unused `DATABASE_URL` to this service. Now passes `DB_HOST`/`DB_PORT`/`DB_USER`/`DB_PASSWORD`/`DB_NAME` matching `data-source.ts`, plus `FRONTEND_URL` and `GOOGLE_CALLBACK_URL`. `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`/MailerSend vars are still not in that file (they're real secrets, not safe to commit) — set them via your actual secret store before relying on OAuth/email in that deployment.
- **Dockerfile never built `dist/`.** It ran `npm install --production` (skipping `@nestjs/cli`) and `CMD ["npm", "start"]` with no build step — the container could not have booted. Now a two-stage build: full `npm install` + `npm run build` in the build stage, `npm install --production` + the compiled `dist/` in the runtime stage. Verified locally: `npm run build` produces a `dist/main.js` that correctly resolves the `@xxx/*` path aliases (Nest's own compiler rewrites them to relative `require()`s) and boots up to the DB-connect step.
- Also added a `heroku-postbuild` script (`npm run build`) to `package.json` so the Heroku/Procfile deploy path builds reliably too, independent of the Docker path.
- **`init-scripts/` referenced by `docker-compose.yml` didn't exist**, so neither `udomi_db` nor `kdrive_db` would ever get created in a fresh Postgres volume. Added `/var/www/init-scripts/01-create-databases.sql`. Note: Postgres only runs init scripts on a **first-ever** init of an empty data volume — if `postgres_data` already has data, create the databases manually instead.

## Remaining gotchas (not fixed — need a product/architecture decision, not a pure bug fix)

1. **`synchronize: true`, no migrations.** Schema changes are made by editing entity classes and restarting — TypeORM auto-alters the table. There is no migration history; be careful with destructive column changes against the production DB.
2. **Repositories bypass Nest DI.** `infrastructure/*.repository.ts` call `AppDataSource.getRepository(Entity)` directly (the raw TypeORM DataSource singleton from `config/data-source.ts`), not `@InjectRepository`. `TypeOrmModule.forFeature([User])` in `app.module.ts` is effectively unused. Works fine as-is; just don't expect `@InjectRepository` to do anything if you add it elsewhere.
3. **Email verification is enforced only once email works.** `UserService.requireVerified` blocks posting/messaging for unverified users when `MailService.isConfigured()` (SMTP set); before that, nobody could verify, so it's skipped. Login itself never requires verification.

See `ARCHITECTURE.md` for the full entity model and every endpoint.

**Production deployment (since 2026-10-28):** `/var/www/udomi-me/docker-compose.yml` (backend + frontend + own Postgres `db`, secrets in `/var/www/udomi-me/.env`), routed by the shared Caddy proxy via `/var/www/udomi-me/caddy/site.caddy`. Deployment notes elsewhere in these docs that mention nginx, certbot, `/var/www/docker-compose.yml`, `init-scripts` or a shared `postgres-db` describe the pre-2026-10-28 setup. See `/var/www/CLAUDE.md`.
