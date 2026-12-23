import { getAuth } from '@/server/auth';
import {
    checkRateLimit,
    checkTrustedOrigin,
    getClientIp,
    getSession,
    jsonNoStore,
    readJsonBody,
} from '@/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
    const session = await getSession(request);
    if (!session?.user) return jsonNoStore({ error: 'Please sign in.' }, 401);
    return jsonNoStore({ username: session.user.name, avatar_url: session.user.image || null });
}

export async function POST(request: Request): Promise<Response> {
    const originError = checkTrustedOrigin(request);
    if (originError) return originError;
    const session = await getSession(request);
    const rateError = checkRateLimit(session?.user.id || getClientIp(request) || 'anonymous');
    if (rateError) return rateError;
    if (!session?.user) return jsonNoStore({ error: 'Please sign in.' }, 401);

    const parsed = await readJsonBody(request, 4 * 1024);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data && typeof parsed.data === 'object' ? (parsed.data as Record<string, unknown>) : {};
    const name = typeof body.username === 'string' ? body.username.trim() : '';
    if (name.length < 3 || name.length > 15) {
        return jsonNoStore({ error: 'Username must be 3–15 characters.' }, 400);
    }
    await getAuth().api.updateUser({ headers: request.headers, body: { name } });
    return jsonNoStore({ username: name, avatar_url: session.user.image || null });
}
