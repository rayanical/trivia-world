# Development & Self-Hosting

This guide covers local setup, environment variables, database migrations, deployment, and tests for Trivia World.

## Prerequisites

- **Node.js 24.22.1** or a newer 24.x patch with npm (`.nvmrc` and `.node-version` in `trivia-world/` pin the version)
- **Bun** (used for database migrations and the API/unit test suite)
- **PostgreSQL** (local instance or a separate Neon development branch)
- **Resend** credentials if testing account emails / password resets

## Local setup

```sh
git clone https://github.com/rayanical/trivia-world.git
cd trivia-world/trivia-world
npm ci
npm --prefix worker ci
cp .env.example .env.local
cp worker/.dev.vars.example worker/.dev.vars
```

If you use `nvm`, run `nvm install && nvm use` inside `trivia-world/` before `npm ci`.

Fill in `.env.local` and `worker/.dev.vars` using the table below. Use the same random `REALTIME_SHARED_SECRET` in both files:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Apply database migrations once, then start Next.js and the local Cloudflare Worker in separate terminals from `trivia-world/`:

```sh
# Apply Better Auth + application database migrations
bun --env-file=.env.local run db:migrate

# Terminal 1: Next.js frontend + API routes (port 3000)
npm run dev

# Terminal 2: Cloudflare Worker + Durable Objects (port 8787)
npm run dev:realtime
```

Open [localhost:3000](http://localhost:3000). `GET /api/health` checks the Postgres connection and `GET http://localhost:8787/health` checks the realtime Worker. Trivia questions require outbound access to The Trivia API; Guess Who artwork is bundled locally.

## Configuration

[`.env.example`](../.env.example) and [`worker/.dev.vars.example`](../worker/.dev.vars.example) contain local defaults.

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

Optional Vercel variables: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` enable Google sign-in together; `AUTH_TRUSTED_ORIGINS` adds comma-separated origins; `DATABASE_URL_UNPOOLED` overrides the direct migration connection.

> [!WARNING]
> Keep `.env.local` and `worker/.dev.vars` out of Git. Only `NEXT_PUBLIC_*` variables belong in the browser bundle; database credentials, auth secrets, shared HMAC secrets, and email keys must stay server-side.

## Database migrations

```sh
bun --env-file=.env.local run db:migrate
```

For Neon, the migration runner resolves the pooled hostname to its direct endpoint so the advisory lock stays on one session. Keep applied migrations unchanged; new schema changes require a new migration file and an entry in the migration runner.

## Deployment

| Service | Plan & Free Limits | Configuration |
| --- | --- | --- |
| **Vercel** | Hobby ($0/mo; 1M invocations/mo, 300s Fluid Compute maxDuration, 2 GB memory) | Project root `trivia-world`, Next.js preset, production URL `https://trivia-world-omega.vercel.app` |
| **Cloudflare Workers + Durable Objects** | Workers Free ($0/mo; 100k req/day, 13k GB-s/day, 5 GB SQLite DO storage, zero idle WebSocket hibernation compute) | Deploy from `trivia-world/worker` with `npx wrangler deploy`; SQLite DO classes (`new_sqlite_classes`) at `https://trivia-world-realtime.trivia-world-realtime.workers.dev` |
| **Neon / Resend** | Free tiers | PostgreSQL database and transactional email delivery |

> [!NOTE]
> If Vercel Bot Protection (`Challenge`) is enabled, add a Vercel Firewall bypass rule allowing `POST /api/internal/stats` (when the `x-trivia-signature` header is present) and `GET /api/health` so Durable Object callbacks and health probes are not challenged.

## Checks and tests

```sh
# From trivia-world/
npm run lint
npm run typecheck
npm run build
npm run test:worker
```

The Bun test suite covers Vercel API route handlers (auth, avatars, solo scoring, signed realtime tickets, signed internal stats), Trivia engine rules, protocol HMAC signatures, background saves, question buffering, and Guess Who rules. Integration tests require a disposable local Postgres database and reject remote database URLs:

```sh
export TEST_DATABASE_URL=postgresql://localhost/trivia_test

DATABASE_URL="$TEST_DATABASE_URL" DATABASE_URL_UNPOOLED="$TEST_DATABASE_URL" \
  bun --env-file=.env.local run db:migrate

bun test tests
```

The Cloudflare Worker suite (`npm run test:worker`) runs inside real `workerd` via `@cloudflare/vitest-plugin` and verifies edge origin/ticket security, Trivia & Guess Who synchronization, Durable Object Alarms, WebSocket Hibernation attachments, real Durable Object eviction (`evictDurableObject`) with hibernated sockets, signed stats retry queues, rate limiting, and round-trip latency.
