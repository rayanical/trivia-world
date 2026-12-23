import { verifyInternalRequest, type InternalStatEvent } from '@/lib/realtime-protocol';
import { getRealtimeSecret } from '@/server/config';
import { getDb } from '@/server/db';
import { jsonNoStore, readBoundedBytes } from '@/server/http';
import { recordGame, recordQuestion, type Difficulty } from '@/server/stats';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const validDifficulties = new Set<Difficulty>(['easy', 'medium', 'hard']);

function parseEvents(input: unknown): InternalStatEvent[] | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const raw = (input as Record<string, unknown>).events;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) return null;
    const events: InternalStatEvent[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const entry = item as Record<string, unknown>;
        if (
            typeof entry.userId !== 'string' ||
            !entry.userId ||
            entry.userId.length > 128 ||
            typeof entry.eventId !== 'string' ||
            !entry.eventId ||
            entry.eventId.length > 128
        ) {
            return null;
        }
        if (entry.kind === 'question') {
            if (
                typeof entry.difficulty !== 'string' ||
                !validDifficulties.has(entry.difficulty as Difficulty) ||
                typeof entry.correct !== 'boolean'
            ) {
                return null;
            }
            events.push({
                kind: 'question',
                userId: entry.userId,
                eventId: entry.eventId,
                difficulty: entry.difficulty as Difficulty,
                correct: entry.correct,
            });
        } else if (entry.kind === 'game') {
            if (typeof entry.won !== 'boolean') return null;
            events.push({
                kind: 'game',
                userId: entry.userId,
                eventId: entry.eventId,
                won: entry.won,
            });
        } else {
            return null;
        }
    }
    return events;
}

export async function POST(request: Request): Promise<Response> {
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
        return jsonNoStore({ error: 'Unsupported content type.' }, 415);
    }
    const read = await readBoundedBytes(request, 64 * 1024);
    if (!read.ok) return read.response;
    const rawBody = new TextDecoder().decode(read.bytes);
    const valid = await verifyInternalRequest(rawBody, request.headers, getRealtimeSecret());
    if (!valid) {
        return jsonNoStore({ error: 'Unauthorized.' }, 401);
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(rawBody);
    } catch {
        return jsonNoStore({ error: 'Invalid JSON payload.' }, 400);
    }
    const events = parseEvents(parsed);
    if (!events) {
        return jsonNoStore({ error: 'Invalid statistics payload.' }, 400);
    }

    const client = await getDb().connect();
    let recorded = 0;
    try {
        await client.query('BEGIN');
        for (let i = 0; i < events.length; i++) {
            const event = events[i];
            const sp = `ev_${i}`;
            await client.query(`SAVEPOINT ${sp}`);
            try {
                if (event.kind === 'question') {
                    await recordQuestion(
                        client,
                        event.userId,
                        event.eventId,
                        'multiplayer',
                        event.difficulty,
                        event.correct,
                    );
                } else {
                    await recordGame(client, event.userId, event.eventId, event.won);
                }
                await client.query(`RELEASE SAVEPOINT ${sp}`);
                recorded += 1;
            } catch (error) {
                await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
                // Ignore missing/deleted user FK violations so one account cannot drop other players' stats.
                const pgCode = (error as { code?: string })?.code;
                if (pgCode !== '23503') throw error;
            }
        }
        await client.query('COMMIT');
        return jsonNoStore({ ok: true, recorded });
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}
