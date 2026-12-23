import { getDb } from '@/server/db';
import { jsonNoStore } from '@/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
    try {
        await getDb().query('SELECT 1');
        return jsonNoStore({ ok: true });
    } catch {
        return jsonNoStore({ ok: false }, 503);
    }
}
