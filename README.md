<div align="center">
  <img src="trivia-world/public/logo.png" alt="Trivia World logo" width="112" height="112" />
  <h1>Trivia World</h1>
  <p>Play trivia. Challenge your friends. Guess their secret.</p>
  <p>
    <a href="https://trivia-world-omega.vercel.app/">Play Trivia</a> ·
    <a href="https://trivia-world-omega.vercel.app/guess-who">Play Guess Who</a> ·
    <a href="#getting-started">Run locally</a> ·
    <a href="#project-map">Explore the code</a>
  </p>
</div>

Trivia World is a serverless browser game built with Next.js, React, and
TypeScript on Vercel Functions, paired with Cloudflare Workers and SQLite-backed
Durable Objects for real-time multiplayer. Play as a guest, or create an account
to save your trivia statistics and customize your profile.

## Game modes

| Mode | How it works |
| --- | --- |
| **Solo trivia** | Pick a category and difficulty, answer multiple-choice questions, and get immediate answer feedback. Ready questions are prefetched and answer saves retry in the background. |
| **Multiplayer trivia** | Invite friends with a room code, link, or QR code. The host chooses the category, difficulty, question count, and optional timer. Players answer together, see results, and can rematch. |
| **Guess Who** | Two players share a randomized 20-card board and privately choose a secret. Ask yes/no questions, cross out cards privately, and guess your opponent's choice. Play with text questions or talk in person/on your own call. |

Guess Who includes **celebrities, animals, and foods**, plus a random-category
option. A wrong guess uses the current turn and skips the next; a correct guess
wins. Rematch with a fresh board or return both players to the lobby to change
settings. Ready indicators are advisory; the host decides when to start.

Accounts support email/password sign-in, password resets, optional Google
sign-in, profile avatars, and server-recorded trivia statistics. Guess Who does
not record rankings or match statistics yet.

## How it is built

| Part | Implementation |
| --- | --- |
| Frontend & REST API | Next.js 15 App Router, React 19, TypeScript, Tailwind CSS 4, Vercel Functions |
| Real-time multiplayer | Cloudflare Workers and SQLite-backed Durable Objects (`TriviaRoom`, `GuessRoom`) with native WebSockets, WebSocket Hibernation, and Durable Object Alarms |
| Database | PostgreSQL on Neon |
| Accounts & email | Better Auth and Resend |
| Avatars | Validated, cropped 256×256 WebP images stored in Postgres; no object storage service |
| Hosting | Vercel Hobby (frontend + REST API) and Cloudflare Workers Free (realtime Worker + Durable Objects) — $0/month fixed hosting cost |

Guest session checks and solo games skip Neon. Guest scores stay in the browser.
Signed-in players can reuse a signed session cookie for up to one minute.
Protected API routes check the database before granting access. New accounts
can play immediately without email verification. Password resets still need
a verified sender in Resend.

All `/api/*` endpoints run directly as first-party Vercel Functions, keeping
Better Auth session cookies on the frontend domain. For multiplayer, signed-in
players fetch a short-lived HMAC-signed ticket from `POST /api/realtime/ticket`
and pass it via `Sec-WebSocket-Protocol` when connecting over native WebSockets
to the room's dedicated Durable Object. Each room persists state, timers, and
pending stats in embedded SQLite so active games survive instance restarts and
hibernate with zero idle compute duration. Authenticated multiplayer stats are
posted back to `POST /api/internal/stats` with an HMAC signature and retried via
Durable Object Alarms if delivery fails.

## Getting started

You need **Node.js 24.22.1 or a newer 24.x patch with npm**, **Bun**, and a **Postgres database**. Use a local
database or a separate Neon development branch. Resend credentials are required
for account email configuration.

```sh
git clone https://github.com/rayanical/trivia-world.git
cd trivia-world/trivia-world
npm ci
npm --prefix worker ci
cp .env.example .env.local
cp worker/.dev.vars.example worker/.dev.vars
```

If you use nvm, run `nvm install` and `nvm use` in the app directory before
`npm ci`. The checked-in `.nvmrc` and `.node-version` select the patched runtime.

Fill in `.env.local` and `worker/.dev.vars` using the configuration below. Use
the same random `REALTIME_SHARED_SECRET` in both files; generate secrets with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Apply database migrations once, then start Next.js and the local Cloudflare
Worker in **separate terminals**, from `trivia-world/`:

```sh
# Apply Better Auth + application database migrations
bun --env-file=.env.local run db:migrate

# Terminal 1: start Next.js (frontend + API routes on port 3000)
npm run dev

# Terminal 2: start Cloudflare Worker + Durable Objects (port 8787)
npm run dev:realtime
```

Open [localhost:3000](http://localhost:3000). `GET /api/health` checks the
Postgres connection and `GET http://localhost:8787/health` checks the realtime
Worker. Trivia questions require access to The Trivia API; Guess Who artwork is
bundled locally.

### Configuration

[`.env.example`](trivia-world/.env.example) and
[`worker/.dev.vars.example`](trivia-world/worker/.dev.vars.example) contain the
local defaults.

| Variable | Where | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_REALTIME_URL` | Vercel (public) | Cloudflare Worker base URL; locally `http://localhost:8787` |
| `NEXT_PUBLIC_APP_URL` | Vercel (public, optional) | Canonical frontend URL for Open Graph metadata |
| `DATABASE_URL` | Vercel (server only) | Neon Postgres pooled connection string with TLS |
| `FRONTEND_URL` | Vercel (server only) | Primary allowed frontend origin; locally `http://localhost:3000` |
| `BETTER_AUTH_URL` | Vercel (server only) | Public frontend URL used for auth links and callbacks |
| `BETTER_AUTH_SECRET` | Vercel (server only) | Stable random secret, at least 32 characters |
| `REALTIME_SHARED_SECRET` | Vercel + Cloudflare Worker secret | Shared HMAC secret for short-lived WebSocket auth tickets and signed internal stats |
| `RESEND_API_KEY` | Vercel (server only) | API key for account email delivery |
| `RESEND_FROM_EMAIL` | Vercel (server only) | Sender address configured in Resend |
| `TRUSTED_ORIGINS` | Cloudflare Worker var | Comma-separated allowed frontend origins for CORS and WebSocket upgrades |
| `APP_API_URL` | Cloudflare Worker var | Frontend base URL for `POST /api/internal/stats` callbacks |

Optional Vercel variables: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` enable
Google sign-in together; `AUTH_TRUSTED_ORIGINS` adds comma-separated origins;
`DATABASE_URL_UNPOOLED` overrides the direct migration connection.

> [!WARNING]
> Keep `.env.local` and `worker/.dev.vars` out of Git. Only `NEXT_PUBLIC_*`
> variables belong in the browser bundle; database credentials, auth secrets,
> shared HMAC secrets, and email keys must remain server-side.

### Database migrations

Apply Better Auth and application schema migrations with:

```sh
bun --env-file=.env.local run db:migrate
```

For Neon, migrations automatically resolve the pooled hostname to its direct
endpoint so the migration lock stays on one session. Keep an applied migration
unchanged; subsequent schema changes need a new migration and an update to the
migration runner.

## Deployment

| Service | Plan & Free Limits | Configuration |
| --- | --- | --- |
| **Vercel** | Hobby ($0/mo; 1M invocations/mo, 300s Fluid Compute maxDuration, 2 GB memory) | Project root `trivia-world`, Next.js preset, production URL `https://trivia-world-omega.vercel.app` |
| **Cloudflare Workers + Durable Objects** | Workers Free ($0/mo; 100k req/day, 13k GB-s/day, 5 GB SQLite DO storage, zero idle WebSocket hibernation compute) | Deploy from `trivia-world/worker` with `npx wrangler deploy`; SQLite DO classes (`new_sqlite_classes`) at `https://trivia-world-realtime.trivia-world-realtime.workers.dev` |
| **Neon / Resend** | Free tiers | Existing PostgreSQL database and transactional email delivery |

> [!NOTE]
> If Vercel Bot Protection (`Challenge`) is enabled, add a Vercel Firewall bypass
> rule allowing `POST /api/internal/stats` (when the `x-trivia-signature` header
> is present) and `GET /api/health` so Durable Object callbacks and health probes
> are not challenged.

## Checks and tests

```sh
# From trivia-world/
npm run lint
npm run typecheck
npm run build
npm run test:worker
```

The Bun test suite covers Vercel API route handlers (auth, avatars, solo
scoring, signed realtime tickets, signed internal stats), Trivia engine rules,
protocol HMAC signatures, background saves, question buffering, and Guess Who
rules. Integration tests require a **disposable local Postgres database** and
reject remote database URLs:

```sh
export TEST_DATABASE_URL=postgresql://localhost/trivia_test

DATABASE_URL="$TEST_DATABASE_URL" DATABASE_URL_UNPOOLED="$TEST_DATABASE_URL" \
  bun --env-file=.env.local run db:migrate

bun test tests
```

The Cloudflare Worker test suite (`npm run test:worker`) runs inside real
`workerd` via `@cloudflare/vitest-plugin` and verifies edge origin/ticket
security, Trivia & Guess Who synchronization, Durable Object Alarms, WebSocket
Hibernation attachments, real Durable Object eviction (`evictDurableObject`)
with hibernated sockets, signed stats retry queues, rate limiting, and
round-trip latency.

## Card sources

Guess Who uses a reviewed catalogue of **169 cards**: 60 celebrities, 51 animals
(without birds), and 58 foods. Animal and food artwork comes from Twemoji;
celebrity names and portraits are imported through Wikidata and Wikimedia Commons.
Images and attribution metadata are checked in, so starting a match does not call
an external image or catalogue API. Individual image credits are available
[in the app](https://trivia-world-omega.vercel.app/guess-who/credits).

## Project map

| Path | Contents |
| --- | --- |
| `trivia-world/src/app/` | Pages, game screens, and Vercel Function API Route Handlers (`src/app/api/`) |
| `trivia-world/src/server/` | Lazy Postgres pool, Better Auth, HTTP boundary helpers, trivia provider, and Guess Who engine |
| `trivia-world/src/lib/` | Shared realtime protocol & HMAC helpers, pure Trivia engine, Guess Who types/catalogue, and native WebSocket client |
| `trivia-world/worker/` | Cloudflare Worker edge router and SQLite-backed `TriviaRoom` & `GuessRoom` Durable Objects |
| `trivia-world/migrations/` | Application database schema |
| `trivia-world/tests/` | Bun unit and Postgres/Vercel API integration tests |
| `trivia-world/scripts/` | Migrations and catalogue import tools |
| `trivia-world/public/` | Logo, social images, and bundled card artwork |
