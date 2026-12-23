import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { Response as MfResponse } from 'miniflare';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { defineConfig } from 'vitest/config';

const TEST_SECRET = 'test-realtime-shared-secret-not-for-production';

function jsonRes(data: unknown, status = 200) {
    return new MfResponse(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function verifyHmac(body: string, timestamp: string | null, signature: string | null): boolean {
    if (!timestamp || !signature || !/^\d{13}$/.test(timestamp)) return false;
    const expected = createHmac('sha256', TEST_SECRET).update(`${timestamp}.${body}`).digest();
    const padded = signature + '='.repeat((4 - (signature.length % 4)) % 4);
    const actual = Buffer.from(padded.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

let verifiedStatsCount = 0;
let retryFailCount = 0;

export default defineConfig({
    plugins: [
        cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
                bindings: {
                    TRUSTED_ORIGINS: 'http://localhost:3000',
                    APP_API_URL: 'https://mock-app.internal',
                    REALTIME_SHARED_SECRET: TEST_SECRET,
                },
                outboundService: async (request) => {
                    const url = new URL(request.url);
                    if (url.hostname === 'the-trivia-api.com' && url.pathname.startsWith('/v2/questions')) {
                        if (url.searchParams.get('categories') === 'history') {
                            return new MfResponse('Unavailable', { status: 503 });
                        }
                        const limit = Number(url.searchParams.get('limit')) || 10;
                        const items = Array.from({ length: limit }, (_, idx) => ({
                            question: { text: `Question ${idx + 1}: What is 2 + 2?` },
                            category: 'science',
                            difficulty: 'easy',
                            correctAnswer: '4',
                            incorrectAnswers: ['1', '2', '3'],
                        }));
                        return jsonRes(items);
                    }
                    if (url.hostname === 'mock-app.internal' && url.pathname === '/api/internal/stats') {
                        const body = await request.text();
                        const okSig = verifyHmac(
                            body,
                            request.headers.get('x-trivia-timestamp'),
                            request.headers.get('x-trivia-signature'),
                        );
                        if (!okSig) return jsonRes({ error: 'Invalid signature' }, 401);
                        if (body.includes('u-retry')) {
                            retryFailCount += 1;
                            return new MfResponse('Internal Error', { status: 500 });
                        }
                        verifiedStatsCount += 1;
                        return jsonRes({ ok: true });
                    }
                    if (url.hostname === 'mock-app.internal' && url.pathname === '/test-counters') {
                        return jsonRes({ verifiedStatsCount, retryFailCount });
                    }
                    return new MfResponse(`Blocked unexpected outbound fetch: ${url.toString()}`, { status: 502 });
                },
            },
        }),
    ],
});
