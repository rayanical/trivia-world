import { signRealtimeTicket } from '@/lib/realtime-protocol';
import { getRealtimeSecret } from '@/server/config';
import {
    checkRateLimit,
    checkTrustedOrigin,
    getClientIp,
    getSession,
    jsonNoStore,
} from '@/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
    const originError = checkTrustedOrigin(request);
    if (originError) return originError;
    const session = await getSession(request);
    const rateError = checkRateLimit(session?.user.id || getClientIp(request) || 'anonymous');
    if (rateError) return rateError;
    if (!session?.user) {
        return jsonNoStore({ token: null, user: null });
    }
    const user = {
        id: session.user.id,
        name: session.user.name,
        avatar: session.user.image || null,
    };
    const token = await signRealtimeTicket(user, getRealtimeSecret());
    return jsonNoStore({ token, user });
}
