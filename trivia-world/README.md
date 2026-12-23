<div align="center">
  <img src="public/logo.png" alt="Trivia World logo" width="96" height="96" />
  <h1>Trivia World</h1>
  <p>Solo trivia, real-time multiplayer, and two-player Guess Who.</p>
  <p><a href="https://trivia-world-omega.vercel.app/">Play online</a> · <a href="../README.md">Full project guide</a></p>
</div>

This directory contains the Next.js frontend, Vercel Function API routes
(`src/app/api/`), and the Cloudflare Workers + Durable Objects realtime backend
(`worker/`). Neon Postgres stores accounts, sessions, profiles, trivia
statistics, and avatars; Better Auth and Resend handle account sign-in and
email. Guest session checks and solo games skip Neon, and new accounts can play
without email verification (password resets still require a verified Resend
sender). Guess Who uses a bundled, curated card catalogue and private
server-managed secrets.

## Run from this directory

Install Node.js 24.22.1 or a newer 24.x patch, npm, and Bun, prepare a development Postgres database, then:

```sh
npm ci
npm --prefix worker ci
cp .env.example .env.local
cp worker/.dev.vars.example worker/.dev.vars
```

If you use nvm, run `nvm install` and `nvm use` before `npm ci`.

Fill in `.env.local` and `worker/.dev.vars` using the [configuration guide](../README.md#configuration),
apply migrations, then run Next.js and the realtime Worker in separate terminals:

```sh
bun --env-file=.env.local run db:migrate
npm run dev
```

```sh
npm run dev:realtime
```

Open [localhost:3000](http://localhost:3000). The realtime Worker defaults to
port 8787 (`GET /health`).

> [!IMPORTANT]
> Active multiplayer rooms persist in SQLite-backed Cloudflare Durable Objects
> with WebSocket Hibernation and Alarms, so games survive instance restarts with
> zero idle compute charges.

See the [repository README](../README.md) for prerequisites, environment variables,
deployment, tests, and the project map. The [Guess Who guide](docs/guess-who.md)
documents game rules, card sourcing, and artwork credits.
