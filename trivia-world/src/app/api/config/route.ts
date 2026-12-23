import { isGoogleEnabled } from '@/server/auth';
import { jsonNoStore } from '@/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
    return jsonNoStore({ googleEnabled: isGoogleEnabled() });
}
