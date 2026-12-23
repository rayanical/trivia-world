import { getDb } from '@/server/db';
import { getSession, jsonNoStore } from '@/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
    const session = await getSession(request);
    if (!session?.user) return jsonNoStore({ error: 'Please sign in.' }, 401);
    const db = getDb();
    // Lazy provisioning works for both email signup and optional Google login.
    await db.query('INSERT INTO user_stats (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [session.user.id]);
    const result = await db.query('SELECT * FROM user_stats WHERE user_id = $1', [session.user.id]);
    return jsonNoStore(result.rows[0]);
}
