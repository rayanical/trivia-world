import { guestQuestion } from '@/server/guest-solo';
import { createHash } from 'node:crypto';
import { getDb } from '@/server/db';
import { recordQuestion, type Difficulty } from '@/server/stats';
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

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export async function POST(request: Request): Promise<Response> {
    const originError = checkTrustedOrigin(request);
    if (originError) return originError;
    const session = await getSession(request);
    const rateError = checkRateLimit(session?.user.id || getClientIp(request) || 'anonymous');
    if (rateError) return rateError;

    const parsed = await readJsonBody(request, 8 * 1024);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data && typeof parsed.data === 'object' ? (parsed.data as Record<string, unknown>) : {};
    const { id, answer, token } = body;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id) || typeof answer !== 'string' || answer.length > 2000) {
        return jsonNoStore({ error: 'Invalid answer.' }, 400);
    }

    if (!session || (typeof token === 'string' && token.includes('.'))) {
        const question = guestQuestion(id, token);
        if (!question) return jsonNoStore({ error: 'Question unavailable. Start a new game.' }, 404);
        if (!question.answers.includes(answer)) return jsonNoStore({ error: 'Choose one of the offered answers.' }, 400);
        return jsonNoStore({ correct: answer === question.correct, correctAnswer: question.correct });
    }

    const client = await getDb().connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(
            'SELECT * FROM solo_questions WHERE id = $1 AND expires_at > now() FOR UPDATE',
            [id],
        );
        const question = result.rows[0];
        const allowed =
            question &&
            (question.user_id
                ? question.user_id === session?.user.id
                : typeof token === 'string' && hashToken(token) === question.guest_token_hash);
        if (!allowed) {
            await client.query('ROLLBACK');
            return jsonNoStore({ error: 'Question unavailable. Start a new game.' }, 404);
        }
        if (!Array.isArray(question.answers) || !question.answers.includes(answer)) {
            await client.query('ROLLBACK');
            return jsonNoStore({ error: 'Choose one of the offered answers.' }, 400);
        }
        // Retrying a response lost in transit returns the original result without counting twice.
        if (question.answered_at && question.selected_answer !== answer) {
            await client.query('ROLLBACK');
            return jsonNoStore({ error: 'This question was already answered.' }, 409);
        }
        const correct = answer === question.correct_answer;
        if (!question.answered_at) {
            await client.query('UPDATE solo_questions SET answered_at = now(), selected_answer = $2 WHERE id = $1', [
                id,
                answer,
            ]);
            if (question.user_id) {
                await recordQuestion(
                    client,
                    question.user_id,
                    `solo:${id}`,
                    'solo',
                    question.difficulty as Difficulty,
                    correct,
                );
            }
        }
        await client.query('COMMIT');
        return jsonNoStore({ correct, correctAnswer: question.correct_answer });
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}
