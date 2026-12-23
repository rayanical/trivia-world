import { guestToken } from '@/server/guest-solo';
import { randomUUID } from 'node:crypto';
import { getDb } from '@/server/db';
import { fetchQuestions, shuffle } from '@/server/trivia';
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

export async function POST(request: Request): Promise<Response> {
    const originError = checkTrustedOrigin(request);
    if (originError) return originError;
    const session = await getSession(request);
    const rateError = checkRateLimit(session?.user.id || getClientIp(request) || 'anonymous');
    if (rateError) return rateError;

    const parsed = await readJsonBody(request, 4 * 1024);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data && typeof parsed.data === 'object' ? (parsed.data as Record<string, unknown>) : {};
    const category = body.category;
    const difficulty = body.difficulty;
    if ((category !== undefined && typeof category !== 'string') || (difficulty !== undefined && typeof difficulty !== 'string')) {
        return jsonNoStore({ error: 'Invalid question filters.' }, 400);
    }

    let questions;
    try {
        questions = await fetchQuestions(10, category, difficulty);
    } catch (error) {
        return jsonNoStore({ error: error instanceof Error ? error.message : 'Unable to fetch questions.' }, 400);
    }

    const userId = session?.user.id || null;
    const rows = questions.map((q) => {
        const id = randomUUID();
        const answers = shuffle([...q.incorrect_answers, q.correct_answer]);
        return { id, q, answers };
    });
    const publicQuestions = rows.map(({ id, q, answers }) => ({
        id,
        token: userId ? undefined : guestToken(id, answers, q.correct_answer),
        question: q.question,
        category: q.category,
        difficulty: q.difficulty,
        correct_answer: q.correct_answer,
        all_answers: answers,
    }));
    if (!userId) return jsonNoStore(publicQuestions);
    const client = await getDb().connect();
    try {
        await client.query('BEGIN');
        await client.query('DELETE FROM solo_questions WHERE expires_at < now()');
        await client.query(
            `INSERT INTO solo_questions (id, user_id, guest_token_hash, difficulty, correct_answer, answers)
            SELECT id::uuid, user_id, guest_token_hash, difficulty, correct_answer, answers
            FROM jsonb_to_recordset($1::jsonb) AS x(id text, user_id text, guest_token_hash text, difficulty text, correct_answer text, answers jsonb)`,
            [
                JSON.stringify(
                    rows.map(({ id, q, answers }) => ({
                        id,
                        user_id: userId,
                        guest_token_hash: null,
                        difficulty: q.difficulty,
                        correct_answer: q.correct_answer,
                        answers,
                    })),
                ),
            ],
        );
        await client.query('COMMIT');
        return jsonNoStore(publicQuestions);
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}
