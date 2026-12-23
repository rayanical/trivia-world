import { getSessionCookie } from 'better-auth/cookies';
import { getAuth } from './auth';
import { getTrustedOrigins } from './config';

type RateEntry = { count: number; reset: number };
const limits = new Map<string, RateEntry>();

export function jsonNoStore(data: unknown, status = 200): Response {
    return Response.json(data, {
        status,
        headers: { 'Cache-Control': 'no-store' },
    });
}

export function getClientIp(request: Request): string | undefined {
    const vercelIp = request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim();
    if (vercelIp) return vercelIp;
    const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded) return forwarded;
    const realIp = request.headers.get('x-real-ip')?.trim();
    return realIp || undefined;
}

export function checkTrustedOrigin(request: Request): Response | null {
    const origin = request.headers.get('origin');
    if (origin && !getTrustedOrigins().includes(origin)) {
        return jsonNoStore({ error: 'Untrusted origin.' }, 403);
    }
    return null;
}

export function checkRateLimit(key: string): Response | null {
    const now = Date.now();
    for (const [entryKey, value] of limits) {
        if (value.reset <= now) limits.delete(entryKey);
    }
    const current = limits.get(key) || { count: 0, reset: now + 60_000 };
    if (++current.count > 120 || limits.size > 10_000) {
        return jsonNoStore({ error: 'Too many requests. Please wait a minute.' }, 429);
    }
    limits.set(key, current);
    return null;
}

export async function getSession(request: Request) {
    if (isGuest(request)) return null;
    return getAuth().api.getSession({ headers: request.headers, query: { disableCookieCache: true } });
}

export function isGuest(request: Request) {
    return !request.headers.has('authorization') && !getSessionCookie(request);
}

export async function readBoundedBytes(
    request: Request,
    maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; response: Response }> {
    const contentLength = Number(request.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        return {
            ok: false,
            response: jsonNoStore(
                { error: maxBytes >= 2 * 1024 * 1024 ? 'File is too large. Maximum upload size is 2 MB.' : 'Request body is too large.' },
                413,
            ),
        };
    }
    if (!request.body) return { ok: true, bytes: new Uint8Array(0) };
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                return {
                    ok: false,
                    response: jsonNoStore(
                        { error: maxBytes >= 2 * 1024 * 1024 ? 'File is too large. Maximum upload size is 2 MB.' : 'Request body is too large.' },
                        413,
                    ),
                };
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return { ok: true, bytes: merged };
}

export async function readJsonBody(
    request: Request,
    maxBytes: number,
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
        return { ok: false, response: jsonNoStore({ error: 'Unsupported content type.' }, 415) };
    }
    const read = await readBoundedBytes(request, maxBytes);
    if (!read.ok) return read;
    try {
        const text = new TextDecoder().decode(read.bytes);
        return { ok: true, data: text ? JSON.parse(text) : {} };
    } catch {
        return { ok: false, response: jsonNoStore({ error: 'Invalid JSON request body.' }, 400) };
    }
}
