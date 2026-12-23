import {
    generateRoomCode,
    ROOM_CODE_PATTERN,
    UUID_PATTERN,
    verifyRealtimeTicket,
    type VerifiedIdentity,
} from '../../src/lib/realtime-protocol';
import { parseTrustedOrigins, type Env } from './env';
import { GuessRoom } from './guess-room';
import { TriviaRoom } from './trivia-room';

export { TriviaRoom, GuessRoom };

function corsHeaders(origin: string | null, trusted: string[]): Record<string, string> {
    const headers: Record<string, string> = {
        Vary: 'Origin',
        'Cache-Control': 'no-store',
    };
    if (origin && trusted.includes(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
        headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Guest-Id';
        headers['Access-Control-Max-Age'] = '600';
    }
    return headers;
}

function jsonResponse(body: unknown, status: number, extraHeaders: Record<string, string>): Response {
    return Response.json(body, { status, headers: extraHeaders });
}

function extractWsProtocolAuth(request: Request): {
    ticket: string | null;
    guestId: string | null;
    negotiatedProtocol: string | null;
} {
    const header = request.headers.get('sec-websocket-protocol');
    if (!header) return { ticket: null, guestId: null, negotiatedProtocol: null };
    const parts = header.split(',').map((s) => s.trim()).filter(Boolean);
    let ticket: string | null = null;
    let guestId: string | null = null;
    let negotiatedProtocol: string | null = null;
    for (const part of parts) {
        if (part === 'trivia-v1') negotiatedProtocol = 'trivia-v1';
        else if (part.startsWith('ticket.')) ticket = part.slice('ticket.'.length);
        else if (part.startsWith('guest.')) guestId = part.slice('guest.'.length);
    }
    return { ticket, guestId, negotiatedProtocol };
}

async function authenticateRequest(
    request: Request,
    url: URL,
    env: Env,
): Promise<
    | { ok: true; identity: VerifiedIdentity; negotiatedProtocol: string | null }
    | { ok: false; status: number; error: string }
> {
    const authHeader = request.headers.get('authorization');
    const headerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const protoAuth = extractWsProtocolAuth(request);
    const queryToken = url.searchParams.get('ticket')?.trim() || null;
    const token = headerToken || protoAuth.ticket || queryToken;

    if (token) {
        if (!env.REALTIME_SHARED_SECRET) {
            return { ok: false, status: 503, error: 'Realtime authentication is not configured.' };
        }
        const verified = await verifyRealtimeTicket(token, env.REALTIME_SHARED_SECRET);
        if (!verified) {
            return { ok: false, status: 401, error: 'Your session expired. Please sign in again.' };
        }
        return {
            ok: true,
            negotiatedProtocol: protoAuth.negotiatedProtocol,
            identity: {
                key: `user:${verified.sub}`,
                userId: verified.sub,
                name: verified.name,
                avatar: verified.avatar,
            },
        };
    }

    const rawGuest =
        request.headers.get('x-guest-id')?.trim() ||
        protoAuth.guestId ||
        url.searchParams.get('guestId')?.trim() ||
        '';
    const guestId = UUID_PATTERN.test(rawGuest) ? rawGuest : crypto.randomUUID();
    return {
        ok: true,
        negotiatedProtocol: protoAuth.negotiatedProtocol,
        identity: { key: `guest:${guestId}` },
    };
}

async function readSmallJson(request: Request): Promise<Record<string, unknown> | null> {
    const contentLength = Number(request.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > 4096) return null;
    const text = await request.text();
    if (text.length > 4096) return null;
    if (!text) return {};
    try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
}

const worker: ExportedHandler<Env> = {
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);
        const trusted = parseTrustedOrigins(env.TRUSTED_ORIGINS);
        const origin = request.headers.get('origin');
        const cors = corsHeaders(origin, trusted);

        if (request.method === 'OPTIONS') {
            if (origin && !trusted.includes(origin)) {
                return jsonResponse({ error: 'Untrusted origin.' }, 403, { 'Cache-Control': 'no-store' });
            }
            return new Response(null, { status: 204, headers: cors });
        }

        if (request.method === 'GET' && url.pathname === '/health') {
            return jsonResponse({ ok: true, service: 'trivia-world-realtime' }, 200, cors);
        }

        // Enforce origin allowlist for browser HTTP mutations and WebSocket upgrades.
        if (origin && !trusted.includes(origin)) {
            return jsonResponse({ error: 'Untrusted origin.' }, 403, { 'Cache-Control': 'no-store' });
        }

        const auth = await authenticateRequest(request, url, env);
        if (!auth.ok) {
            return jsonResponse({ error: auth.error }, auth.status, cors);
        }

        // Create Trivia Room
        if (request.method === 'POST' && url.pathname === '/trivia/rooms') {
            const payload = await readSmallJson(request);
            if (!payload) return jsonResponse({ error: 'Invalid request body.' }, 400, cors);
            for (let attempt = 0; attempt < 6; attempt++) {
                const code = generateRoomCode();
                const stub = env.TRIVIA_ROOM.get(env.TRIVIA_ROOM.idFromName(code));
                const response = await stub.fetch('https://room/init', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ code, identity: auth.identity, payload }),
                });
                if (response.status === 409) continue;
                const data = await response.json();
                return jsonResponse(data, response.status, cors);
            }
            return jsonResponse({ error: 'Could not allocate a room code. Please try again.' }, 503, cors);
        }

        // Trivia Room Leave (for keepalive navigation cleanup)
        const triviaLeave = /^\/trivia\/rooms\/([A-Z0-9]{5})\/leave$/.exec(url.pathname);
        if (request.method === 'POST' && triviaLeave) {
            const code = triviaLeave[1];
            const stub = env.TRIVIA_ROOM.get(env.TRIVIA_ROOM.idFromName(code));
            const response = await stub.fetch('https://room/leave', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ identity: auth.identity }),
            });
            return jsonResponse(await response.json(), response.status, cors);
        }

        // Trivia Room WebSocket Upgrade
        const triviaWs = /^\/trivia\/rooms\/([A-Z0-9]{5})\/ws$/.exec(url.pathname);
        if (request.method === 'GET' && triviaWs) {
            if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
                return new Response('Expected WebSocket upgrade.', { status: 426, headers: cors });
            }
            const code = triviaWs[1];
            const stub = env.TRIVIA_ROOM.get(env.TRIVIA_ROOM.idFromName(code));
            const headers = new Headers();
            headers.set('Upgrade', 'websocket');
            headers.set('x-trivia-identity', JSON.stringify(auth.identity));
            if (auth.negotiatedProtocol) headers.set('x-trivia-ws-protocol', auth.negotiatedProtocol);
            return stub.fetch('https://room/ws', { headers });
        }

        // Create Guess Who Room
        if (request.method === 'POST' && url.pathname === '/guess/rooms') {
            const payload = await readSmallJson(request);
            if (!payload) return jsonResponse({ error: 'Invalid request body.' }, 400, cors);
            const previousCode =
                typeof payload.previousCode === 'string' ? payload.previousCode.trim().toUpperCase() : '';
            if (payload.fresh === true && ROOM_CODE_PATTERN.test(previousCode)) {
                const prevStub = env.GUESS_ROOM.get(env.GUESS_ROOM.idFromName(previousCode));
                await prevStub
                    .fetch('https://room/leave', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ identity: auth.identity }),
                    })
                    .catch(() => {});
            }
            for (let attempt = 0; attempt < 6; attempt++) {
                const code = generateRoomCode();
                const stub = env.GUESS_ROOM.get(env.GUESS_ROOM.idFromName(code));
                const response = await stub.fetch('https://room/init', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ code, identity: auth.identity, name: payload.name }),
                });
                if (response.status === 409) continue;
                const data = await response.json();
                return jsonResponse(data, response.status, cors);
            }
            return jsonResponse({ error: 'Could not allocate a room code. Please try again.' }, 503, cors);
        }

        // Guess Who Room Leave
        const guessLeave = /^\/guess\/rooms\/([A-Z0-9]{5})\/leave$/.exec(url.pathname);
        if (request.method === 'POST' && guessLeave) {
            const code = guessLeave[1];
            const stub = env.GUESS_ROOM.get(env.GUESS_ROOM.idFromName(code));
            const response = await stub.fetch('https://room/leave', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ identity: auth.identity }),
            });
            return jsonResponse(await response.json(), response.status, cors);
        }

        // Guess Who Room WebSocket Upgrade
        const guessWs = /^\/guess\/rooms\/([A-Z0-9]{5})\/ws$/.exec(url.pathname);
        if (request.method === 'GET' && guessWs) {
            if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
                return new Response('Expected WebSocket upgrade.', { status: 426, headers: cors });
            }
            const code = guessWs[1];
            const stub = env.GUESS_ROOM.get(env.GUESS_ROOM.idFromName(code));
            const headers = new Headers();
            headers.set('Upgrade', 'websocket');
            headers.set('x-trivia-identity', JSON.stringify(auth.identity));
            if (auth.negotiatedProtocol) headers.set('x-trivia-ws-protocol', auth.negotiatedProtocol);
            return stub.fetch('https://room/ws', { headers });
        }

        return jsonResponse({ error: 'Not found.' }, 404, cors);
    },
};

export default worker;
