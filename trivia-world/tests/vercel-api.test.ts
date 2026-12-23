import { afterAll, beforeAll, expect, mock, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { signInternalRequest, verifyRealtimeTicket } from '../src/lib/realtime-protocol';

// Run only against a disposable local database. No production emails or trivia calls.
const testDatabase = process.env.TEST_DATABASE_URL;
if (!testDatabase || !['localhost', '127.0.0.1'].includes(new URL(testDatabase).hostname)) {
    throw new Error('Set TEST_DATABASE_URL to a disposable local Postgres database and run db:migrate first.');
}

process.env.DATABASE_URL = testDatabase;
process.env.FRONTEND_URL = 'http://localhost:3000';
process.env.BETTER_AUTH_URL = 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET = 'local-test-secret-not-for-production-12345678';
process.env.REALTIME_SHARED_SECRET = 'local-realtime-secret-not-for-production-12345';
process.env.RESEND_API_KEY = 're_test';
process.env.RESEND_FROM_EMAIL = 'test@example.com';

const emails: { to: string; text: string }[] = [];
mock.module('resend', () => ({
    Resend: class {
        emails = {
            send: async (email: { to: string; text: string }) => {
                emails.push(email);
                return { data: { id: 'test' }, error: null };
            },
        };
    },
}));

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(input).startsWith('https://the-trivia-api.com/')) {
            const limit = Number(new URL(String(input)).searchParams.get('limit')) || 10;
            return Response.json(
                Array.from({ length: limit }, () => ({
                    question: { text: 'What is 2 + 2?' },
                    category: 'science',
                    difficulty: 'easy',
                    correctAnswer: '4',
                    incorrectAnswers: ['1', '2', '3'],
                })),
            );
        }
        return originalFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
);

const authRoute = await import('../src/app/api/auth/[...all]/route');
const configRoute = await import('../src/app/api/config/route');
const healthRoute = await import('../src/app/api/health/route');
const profileRoute = await import('../src/app/api/profile/route');
const statsRoute = await import('../src/app/api/stats/route');
const avatarUploadRoute = await import('../src/app/api/avatar/route');
const avatarGetRoute = await import('../src/app/api/avatars/[userId]/route');
const soloQuestionsRoute = await import('../src/app/api/solo/questions/route');
const soloAnswerRoute = await import('../src/app/api/solo/answer/route');
const ticketRoute = await import('../src/app/api/realtime/ticket/route');
const internalStatsRoute = await import('../src/app/api/internal/stats/route');
const { closeDb, getDb } = await import('../src/server/db');

let cookie = '';
let userId = '';
let userEmail = '';

function makeJsonReq(path: string, body: unknown, sessionCookie = cookie, extraHeaders: Record<string, string> = {}) {
    return new Request(`http://localhost:3000${path}`, {
        method: 'POST',
        headers: {
            Origin: 'http://localhost:3000',
            'Content-Type': 'application/json',
            ...(sessionCookie ? { Cookie: sessionCookie } : {}),
            ...extraHeaders,
        },
        body: JSON.stringify(body),
    });
}

function makeGetReq(path: string, sessionCookie = cookie, extraHeaders: Record<string, string> = {}) {
    return new Request(`http://localhost:3000${path}`, {
        method: 'GET',
        headers: {
            ...(sessionCookie ? { Cookie: sessionCookie } : {}),
            ...extraHeaders,
        },
    });
}

beforeAll(async () => {
    userEmail = `serverless-${randomUUID()}@example.com`;
    const signup = await authRoute.POST(
        makeJsonReq('/api/auth/sign-up/email', {
            email: userEmail,
            password: 'TestPass123!',
            name: 'Serverless',
            callbackURL: 'http://localhost:3000',
        }, ''),
    );
    expect(signup.ok).toBe(true);
    expect(signup.headers.get('cache-control')).toBe('no-store');

    expect(emails).toHaveLength(0);
    expect(signup.headers.getSetCookie().length).toBeGreaterThan(0);

    const signin = await authRoute.POST(
        makeJsonReq(
            '/api/auth/sign-in/email',
            { email: userEmail, password: 'TestPass123!' },
            '',
            { 'x-vercel-forwarded-for': '198.51.100.42' },
        ),
    );
    expect(signin.ok).toBe(true);
    cookie = signin.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    const sessionRes = await authRoute.GET(makeGetReq('/api/auth/get-session', cookie));
    const session = await sessionRes.json();
    userId = session.user.id;
    expect(session.session.ipAddress).toBe('198.51.100.42');
}, 20_000);

afterAll(async () => {
    await closeDb();
    globalThis.fetch = originalFetch;
});

test('guest play and cached session reads work without a database connection', async () => {
    const connect = spyOn(getDb(), 'connect').mockImplementation(() => { throw new Error('database offline'); });
    try {
        expect(await (await authRoute.GET(makeGetReq('/api/auth/get-session', ''))).json()).toBeNull();
        expect((await (await authRoute.GET(makeGetReq('/api/auth/get-session'))).json()).user.id).toBe(userId);
        const [q] = await (await soloQuestionsRoute.POST(makeJsonReq('/api/solo/questions', {}, ''))).json();
        const submit = (token: string) => soloAnswerRoute.POST(makeJsonReq('/api/solo/answer', { id: q.id, answer: '4', token }, ''));
        expect(await (await submit(q.token)).json()).toEqual({ correct: true, correctAnswer: '4' });
        expect((await submit('x' + q.token)).status).toBe(404);
        expect(connect).not.toHaveBeenCalled();
    } finally {
        connect.mockRestore();
    }
});

test('health and config endpoints report service readiness', async () => {
    const health = await healthRoute.GET();
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect(health.headers.get('cache-control')).toBe('no-store');

    const cfg = await configRoute.GET();
    expect(cfg.status).toBe(200);
    expect(await cfg.json()).toEqual({ googleEnabled: false });
});

test('profiles require a session, enforce trusted origins, and reject forged image updates', async () => {
    expect((await profileRoute.GET(makeGetReq('/api/profile', ''))).status).toBe(401);
    expect(
        (await profileRoute.POST(makeJsonReq('/api/profile', { username: 'Evil' }, cookie, { Origin: 'https://evil.example' }))).status,
    ).toBe(403);
    const update = await profileRoute.POST(makeJsonReq('/api/profile', { username: 'New Name' }));
    expect(update.ok).toBe(true);
    const profile = await (await profileRoute.GET(makeGetReq('/api/profile'))).json();
    expect(profile.username).toBe('New Name');
    expect((await authRoute.POST(makeJsonReq('/api/auth/update-user', { image: 'https://attacker.example/image' }))).status).toBe(400);
    expect((await profileRoute.POST(makeJsonReq('/api/profile', { username: 'x' }))).status).toBe(400);
});

test('avatar bytes are validated, stored, and cached with ETag; failed upload preserves existing avatar', async () => {
    const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'green' } }).png().toBuffer();
    const uploaded = await avatarUploadRoute.POST(
        new Request('http://localhost:3000/api/avatar', {
            method: 'POST',
            headers: { Origin: 'http://localhost:3000', Cookie: cookie, 'Content-Type': 'image/png' },
            body: new Uint8Array(image),
        }),
    );
    expect(uploaded.ok).toBe(true);
    const { avatar_url: url } = await uploaded.json();
    const avatar = await avatarGetRoute.GET(makeGetReq(url, ''), { params: Promise.resolve({ userId }) });
    expect(avatar.status).toBe(200);
    expect(avatar.headers.get('content-type')).toContain('image/webp');
    expect((await sharp(Buffer.from(await avatar.arrayBuffer())).metadata()).width).toBe(256);

    const etag = avatar.headers.get('etag')!;
    const cached = await avatarGetRoute.GET(makeGetReq(url, '', { 'If-None-Match': etag }), { params: Promise.resolve({ userId }) });
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe('');

    const unquoted = await avatarGetRoute.GET(makeGetReq(url, '', { 'If-None-Match': etag.replaceAll('"', '') }), { params: Promise.resolve({ userId }) });
    expect(unquoted.status).toBe(200);
    expect((await unquoted.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const invalid = await avatarUploadRoute.POST(
        new Request('http://localhost:3000/api/avatar', {
            method: 'POST',
            headers: { Origin: 'http://localhost:3000', Cookie: cookie, 'Content-Type': 'image/png' },
            body: 'not an image',
        }),
    );
    expect(invalid.status).toBe(400);
    expect((await avatarGetRoute.GET(makeGetReq(url, ''), { params: Promise.resolve({ userId }) })).ok).toBe(true);
});

test('solo questions and answers are server scored and retries increment stats only once', async () => {
    const batch = await (await soloQuestionsRoute.POST(makeJsonReq('/api/solo/questions', { difficulty: 'easy' }))).json();
    expect(batch).toHaveLength(10);
    const [question] = batch;
    expect(question.correct_answer).toBe('4');
    expect((await soloAnswerRoute.POST(makeJsonReq('/api/solo/answer', { id: question.id, answer: '4' }, ''))).status).toBe(404);
    expect((await soloAnswerRoute.POST(makeJsonReq('/api/solo/answer', { id: question.id, answer: 'not offered' }))).status).toBe(400);

    const body = { id: question.id, answer: '4' };
    expect(await (await soloAnswerRoute.POST(makeJsonReq('/api/solo/answer', body))).json()).toEqual({ correct: true, correctAnswer: '4' });
    expect((await soloAnswerRoute.POST(makeJsonReq('/api/solo/answer', body))).ok).toBe(true);
    expect((await soloAnswerRoute.POST(makeJsonReq('/api/solo/answer', { ...body, answer: '3' }))).status).toBe(409);

    const stats = await (await statsRoute.GET(makeGetReq('/api/stats'))).json();
    expect(stats.solo_questions_answered).toBe(1);
    expect(stats.solo_easy_correct).toBe(1);
    expect(stats.user_id).toBe(userId);
});

test('guest solo questions use an owner token without creating account statistics', async () => {
    const batch = await (await soloQuestionsRoute.POST(makeJsonReq('/api/solo/questions', {}, ''))).json();
    expect(batch).toHaveLength(10);
    const question = batch[batch.length - 1];
    expect((await soloAnswerRoute.POST(makeJsonReq('/api/solo/answer', { id: question.id, answer: '4' }, ''))).status).toBe(404);
    expect((await soloAnswerRoute.POST(makeJsonReq('/api/solo/answer', { id: question.id, token: question.token, answer: '4' }, ''))).ok).toBe(true);
});

test('realtime ticket endpoint mints verified HMAC tokens for signed-in users and null for guests', async () => {
    const guestRes = await ticketRoute.POST(
        new Request('http://localhost:3000/api/realtime/ticket', {
            method: 'POST',
            headers: { Origin: 'http://localhost:3000' },
        }),
    );
    expect(guestRes.ok).toBe(true);
    expect(await guestRes.json()).toEqual({ token: null, user: null });

    const userRes = await ticketRoute.POST(
        new Request('http://localhost:3000/api/realtime/ticket', {
            method: 'POST',
            headers: { Origin: 'http://localhost:3000', Cookie: cookie },
        }),
    );
    expect(userRes.ok).toBe(true);
    const { token, user } = await userRes.json();
    expect(user.id).toBe(userId);
    const verified = await verifyRealtimeTicket(token, process.env.REALTIME_SHARED_SECRET!);
    expect(verified?.sub).toBe(userId);
    expect(verified?.name).toBe('New Name');
});

test('internal stats endpoint requires HMAC signature and records multiplayer stats idempotently', async () => {
    const payload = JSON.stringify({
        events: [
            { kind: 'question', userId, eventId: `question:test:${randomUUID()}`, difficulty: 'hard', correct: true },
            { kind: 'question', userId: 'deleted-nonexistent-user', eventId: `question:missing:${randomUUID()}`, difficulty: 'easy', correct: true },
            { kind: 'game', userId, eventId: `game:test:${randomUUID()}`, won: true },
        ],
    });
    const unauth = await internalStatsRoute.POST(
        new Request('http://localhost:3000/api/internal/stats', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
        }),
    );
    expect(unauth.status).toBe(401);

    const sigHeaders = await signInternalRequest(payload, process.env.REALTIME_SHARED_SECRET!);
    const first = await internalStatsRoute.POST(
        new Request('http://localhost:3000/api/internal/stats', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...sigHeaders },
            body: payload,
        }),
    );
    expect(first.ok).toBe(true);
    // Duplicate delivery is idempotent
    const second = await internalStatsRoute.POST(
        new Request('http://localhost:3000/api/internal/stats', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...sigHeaders },
            body: payload,
        }),
    );
    expect(second.ok).toBe(true);

    const stats = await (await statsRoute.GET(makeGetReq('/api/stats'))).json();
    expect(stats.multiplayer_questions_answered).toBe(1);
    expect(stats.multiplayer_hard_correct).toBe(1);
    expect(stats.multiplayer_games_played).toBe(1);
    expect(stats.multiplayer_games_won).toBe(1);
});

test('password reset verifies a token and invalidates existing sessions', async () => {
    expect((await authRoute.POST(makeJsonReq('/api/auth/reset-password', { token: 'invalid', newPassword: 'OtherPass123!' }, ''))).ok).toBe(false);
    expect(
        (await authRoute.POST(makeJsonReq('/api/auth/request-password-reset', { email: userEmail, redirectTo: 'http://localhost:3000/reset-password' }, ''))).ok,
    ).toBe(true);
    const resetUrl = new URL(emails.at(-1)!.text.match(/https?:\/\/[^\s]+/)![0]);
    const redirect = await authRoute.GET(makeGetReq(`${resetUrl.pathname}${resetUrl.search}`, ''));
    const resetToken = new URL(redirect.headers.get('location')!).searchParams.get('token');
    expect((await authRoute.POST(makeJsonReq('/api/auth/reset-password', { token: resetToken, newPassword: 'OtherPass123!' }, ''))).ok).toBe(true);
    expect((await profileRoute.GET(makeGetReq('/api/profile', cookie))).status).toBe(401);
    expect(await (await authRoute.GET(makeGetReq('/api/auth/get-session?disableCookieCache=true', cookie))).json()).toBeNull();
});
