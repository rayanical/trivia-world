import { getDb } from '@/server/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
    request: Request,
    context: { params: Promise<{ userId: string }> },
): Promise<Response> {
    const { userId } = await context.params;
    const ifNoneMatch = request.headers.get('if-none-match') || '';
    const matchingVersion = /^"([^"]+)"$/.exec(ifNoneMatch)?.[1] || null;
    const result = await getDb().query(
        'SELECT CASE WHEN version = $2 THEN NULL ELSE data END AS data, content_type, version FROM avatars WHERE user_id = $1',
        [userId, matchingVersion],
    );
    const avatar = result.rows[0];
    if (!avatar) return new Response(null, { status: 404 });
    const etag = `"${avatar.version}"`;
    const headers = {
        'Content-Type': avatar.content_type,
        'X-Content-Type-Options': 'nosniff',
        ETag: etag,
        'Cache-Control': 'public, max-age=3600, must-revalidate',
    };
    if (ifNoneMatch === etag) return new Response(null, { status: 304, headers });
    return new Response(new Uint8Array(avatar.data as Buffer), { status: 200, headers });
}
