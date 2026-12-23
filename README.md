<div align="center">
  <img src="trivia-world/public/logo.png" alt="Trivia World logo" width="112" height="112" />
  <h1>Trivia World</h1>
  <p>Play trivia. Challenge your friends. Guess their secret.</p>
  <p>
    <a href="https://trivia-world-omega.vercel.app/">Play Trivia</a> ·
    <a href="https://trivia-world-omega.vercel.app/guess-who">Play Guess Who</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="trivia-world/docs/development.md">Development Guide</a>
  </p>
</div>

Trivia World is a fast, browser-based party game with solo trivia, live multiplayer trivia rooms, and two-player Guess Who. Jump straight in as a guest with zero sign-up friction, or create an account to track your stats and customize your profile.

## What you can play

| Mode | Experience |
| --- | --- |
| **Solo Trivia** | Pick a category and difficulty, answer multiple-choice questions, and get immediate feedback. Upcoming questions prefetch in the background so rounds stay snappy. |
| **Multiplayer Trivia** | Create a room and invite friends with a room code, shareable link, or QR code. The host picks the category, difficulty, question count, and optional timer. Players answer together, compare live scores, and rematch in one click. |
| **Guess Who** | Two players share a randomized 20-card board and privately lock a secret card across **celebrities**, **animals**, **foods**, or a random mix. Ask yes/no questions in chat or talk in person/on a call, cross out cards privately, and make your final guess. |

### Built for smooth sessions

- **Instant guest play**: Guest sessions and solo games bypass the database completely, so you can start playing immediately without waiting for cold wakes or sign-up flows.
- **Profiles & stats**: Optional accounts support email/password or Google sign-in, cropped profile avatars, and persistent trivia accuracy and match stats. New accounts can play immediately without email verification.
- **Resilient multiplayer**: Active rooms keep their state, timers, and player slots across disconnects and backend restarts.
- **Guess Who rules**: A wrong guess ends your turn and skips your next turn; a correct guess wins immediately. Rematch with a fresh board or return both players to the lobby to change settings.

> [!NOTE]
> Guess Who uses a curated, locally bundled catalogue of **169 cards** (60 celebrities via Wikidata/Wikimedia Commons, 51 animals and 58 foods via Twemoji), so boards load without relying on external image APIs. Full image credits live [in the app](https://trivia-world-omega.vercel.app/guess-who/credits).

## Architecture

Trivia World runs fully serverless with **$0/month fixed hosting cost** by splitting stateless web/API traffic from stateful real-time rooms:

| Layer | Technology |
| --- | --- |
| **Frontend & REST API** | Next.js 15 App Router, React 19, TypeScript, Tailwind CSS 4 on Vercel Functions |
| **Real-time Multiplayer** | Cloudflare Workers + SQLite-backed Durable Objects (`TriviaRoom`, `GuessRoom`) |
| **Database** | PostgreSQL on Neon |
| **Auth & Email** | Better Auth and Resend |
| **Avatars** | Cropped 256×256 WebP stored directly in Postgres (no object storage service) |

### How it works under the hood

- **First-party API & fast reads**: All `/api/*` routes run as Vercel Functions on the frontend domain so Better Auth cookies stay first-party. Guest checks and guest solo rounds never touch Neon; signed-in reads reuse a short-lived signed session cookie, while protected routes verify against the database.
- **One Durable Object per room**: Each Trivia or Guess Who room maps to a dedicated Cloudflare Durable Object backed by embedded SQLite. Active games survive instance evictions and use **WebSocket Hibernation** and **Durable Object Alarms** to keep idle compute at zero.
- **Signed realtime handoff**: Signed-in players mint a short-lived HMAC ticket from `POST /api/realtime/ticket` and send it via `Sec-WebSocket-Protocol` when opening a native WebSocket. Completed multiplayer stats are posted back to `POST /api/internal/stats` with an HMAC signature and retried via Alarms on transient failure.

## Project map

| Path | Contents |
| --- | --- |
| [`trivia-world/src/app/`](trivia-world/src/app/) | Pages, game screens, and Vercel Function API route handlers (`src/app/api/`) |
| [`trivia-world/src/server/`](trivia-world/src/server/) | Lazy Postgres pool, Better Auth, HTTP helpers, trivia provider, and Guess Who engine |
| [`trivia-world/src/lib/`](trivia-world/src/lib/) | Shared realtime protocol & HMAC helpers, pure Trivia engine, Guess Who catalogue, and native WebSocket client |
| [`trivia-world/worker/`](trivia-world/worker/) | Cloudflare Worker edge router and SQLite-backed `TriviaRoom` & `GuessRoom` Durable Objects |
| [`trivia-world/migrations/`](trivia-world/migrations/) | Application database schema |
| [`trivia-world/tests/`](trivia-world/tests/) | Bun unit and Postgres/API integration tests |
| [`trivia-world/public/`](trivia-world/public/) | Logo, social metadata images, and bundled Guess Who artwork |

## Development & self-hosting

See [`trivia-world/docs/development.md`](trivia-world/docs/development.md) for local setup, environment variables, database migrations, deployment, and running the test suites.
