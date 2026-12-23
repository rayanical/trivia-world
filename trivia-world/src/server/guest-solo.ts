import { createHmac, timingSafeEqual } from 'node:crypto';
import { requiredEnv } from './config';

function sign(payload: string) {
    return createHmac('sha256', requiredEnv('BETTER_AUTH_SECRET')).update('guest-solo:' + payload).digest();
}

export function guestToken(id: string, answers: string[], correct: string) {
    const payload = Buffer.from(JSON.stringify({ id, answers, correct, expires: Date.now() + 86_400_000 })).toString('base64url');
    return payload + '.' + sign(payload).toString('base64url');
}

export function guestQuestion(id: string, token: unknown) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const signature = Buffer.from(parts[1], 'base64url');
    if (signature.length !== 32 || !timingSafeEqual(signature, sign(parts[0]))) return null;
    const question = JSON.parse(Buffer.from(parts[0], 'base64url').toString()) as {
        id: string; answers: string[]; correct: string; expires: number;
    };
    return question.id === id && question.expires > Date.now() ? question : null;
}
