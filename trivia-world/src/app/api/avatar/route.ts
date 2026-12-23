import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { getDb } from '@/server/db';
import {
    checkRateLimit,
    checkTrustedOrigin,
    getClientIp,
    getSession,
    jsonNoStore,
    readBoundedBytes,
} from '@/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
    const originError = checkTrustedOrigin(request);
    if (originError) return originError;
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.toLowerCase().startsWith('image/')) {
        return jsonNoStore({ error: 'Unsupported content type.' }, 415);
    }
    const session = await getSession(request);
    const rateError = checkRateLimit(session?.user.id || getClientIp(request) || 'anonymous');
    if (rateError) return rateError;
    if (!session?.user) return jsonNoStore({ error: 'Please sign in.' }, 401);

    const read = await readBoundedBytes(request, 2 * 1024 * 1024);
    if (!read.ok) return read.response;
    if (read.bytes.byteLength === 0) {
        return jsonNoStore({ error: 'Choose an image to upload.' }, 400);
    }

    let image: Buffer;
    try {
        // Decode rather than trusting the supplied MIME type; bound decompression size.
        image = await sharp(Buffer.from(read.bytes), { limitInputPixels: 16_000_000, animated: false })
            .rotate()
            .resize(256, 256, { fit: 'cover' })
            .webp({ quality: 80 })
            .toBuffer();
    } catch {
        return jsonNoStore({ error: 'Please choose a valid PNG, JPEG, WebP, or GIF image.' }, 400);
    }
    if (image.length > 262144) {
        return jsonNoStore({ error: 'Image is too large after resizing.' }, 400);
    }

    const version = randomUUID();
    const url = `/api/avatars/${encodeURIComponent(session.user.id)}?v=${version}`;
    const client = await getDb().connect();
    try {
        await client.query('BEGIN');
        await client.query(
            `INSERT INTO avatars (user_id, data, version) VALUES ($1, $2, $3)
            ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, version = EXCLUDED.version`,
            [session.user.id, image, version],
        );
        await client.query('UPDATE "user" SET image = $1, "updatedAt" = now() WHERE id = $2', [url, session.user.id]);
        await client.query('COMMIT');
        return jsonNoStore({ avatar_url: url });
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}
