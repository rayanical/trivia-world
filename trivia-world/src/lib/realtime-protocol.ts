import type { GuessAction, GuessReply, GuessRequest, GuessState } from './guess-who/types';
import type { Difficulty } from '../server/stats';

export type VerifiedIdentity = {
    key: string;
    userId?: string;
    name?: string;
    avatar?: string | null;
};

export type RealtimeTicketPayload = {
    sub: string;
    name: string;
    avatar: string | null;
    iat: number;
    exp: number;
};

export type InternalStatEvent =
    | { kind: 'question'; userId: string; eventId: string; difficulty: Difficulty; correct: boolean }
    | { kind: 'game'; userId: string; eventId: string; won: boolean };

export type InternalStatsPayload = {
    events: InternalStatEvent[];
};

export type TriviaSettings = {
    category?: string;
    difficulty?: string;
    amount: number;
    timeLimit: number | null;
};

export type TriviaPhase = 'lobby' | 'loading' | 'question' | 'reveal' | 'finished';

export type TriviaPlayerView = {
    id: string;
    name: string;
    score: number;
    avatar: string | null;
    answered: boolean;
    disconnected: boolean;
    ready: boolean;
};

export type TriviaQuestionView = {
    index: number;
    question: string;
    category: string;
    difficulty: Difficulty;
    all_answers: string[];
    timeLimit: number | null | undefined;
    endTime: number | null;
};

export type TriviaStateView = {
    phase: TriviaPhase;
    loadingFrom?: 'lobby' | 'finished';
    host: string;
    settings?: TriviaSettings;
    players: TriviaPlayerView[];
    question?: TriviaQuestionView;
    timeLeft: number | null;
    myAnswer?: string;
};

export type TriviaClientMessage =
    | { type: 'join-game'; gameCode: string; player?: { name?: string; avatar?: string | null }; requestId?: string }
    | { type: 'get-players'; gameCode: string }
    | { type: 'get-state'; gameCode: string }
    | { type: 'set-ready'; gameCode: string; ready: boolean }
    | { type: 'start-game'; gameCode: string; settings?: Partial<TriviaSettings> }
    | { type: 'rematch-game'; gameCode: string }
    | { type: 'submit-answer'; gameCode: string; questionIndex: number; answer: string }
    | { type: 'leave-game'; gameCode: string };

export type TriviaServerMessage =
    | { type: 'connected'; socketId: string }
    | { type: 'update-players'; players: TriviaPlayerView[] }
    | { type: 'join-success'; gameCode: string; requestId?: string }
    | { type: 'join-error'; message: string; requestId?: string }
    | ({ type: 'state' } & TriviaStateView)
    | { type: 'game-preparing'; rematch: boolean }
    | { type: 'game-started'; settings: TriviaSettings }
    | ({ type: 'question' } & TriviaQuestionView)
    | { type: 'all-answered'; players: TriviaPlayerView[] }
    | { type: 'question-ended'; correctAnswer: string; players: TriviaPlayerView[]; transitionEnd: number }
    | { type: 'game-over'; players: TriviaPlayerView[] }
    | { type: 'start-error'; message: string }
    | { type: 'stats-error'; message: string }
    | { type: 'error'; message: string };

export type GuessClientMessage = {
    type: 'guess-action';
    request: GuessRequest;
};

export type GuessServerMessage =
    | { type: 'connected'; socketId: string }
    | { type: 'guess-ack'; requestId: string; reply: GuessReply }
    | { type: 'guess-state'; state: GuessState }
    | { type: 'guess-replaced'; message: string }
    | { type: 'error'; message: string };

export type { GuessAction, GuessReply, GuessRequest, GuessState };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function fromBase64Url(input: string): Uint8Array | null {
    if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
    const padded = input + '='.repeat((4 - (input.length % 4)) % 4);
    try {
        const binary = atob(padded.replaceAll('-', '+').replaceAll('_', '/'));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    } catch {
        return null;
    }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
    return crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify'],
    );
}

export async function signRealtimeTicket(
    user: { id: string; name: string; avatar: string | null },
    secret: string,
    ttlMs = 45_000,
    now = Date.now(),
): Promise<string> {
    const payload: RealtimeTicketPayload = {
        sub: user.id,
        name: user.name,
        avatar: user.avatar,
        iat: now,
        exp: now + ttlMs,
    };
    const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
    const key = await importHmacKey(secret);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
    return `${body}.${toBase64Url(sig)}`;
}

export async function verifyRealtimeTicket(
    token: string,
    secret: string,
    now = Date.now(),
): Promise<RealtimeTicketPayload | null> {
    const dot = token.indexOf('.');
    if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) return null;
    const body = token.slice(0, dot);
    const sigBytes = fromBase64Url(token.slice(dot + 1));
    const bodyBytes = fromBase64Url(body);
    if (!sigBytes || !bodyBytes) return null;
    const key = await importHmacKey(secret);
    const valid = await crypto.subtle.verify(
        'HMAC',
        key,
        sigBytes as BufferSource,
        encoder.encode(body),
    );
    if (!valid) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(decoder.decode(bodyBytes));
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
        typeof record.sub !== 'string' ||
        !record.sub ||
        typeof record.name !== 'string' ||
        !record.name ||
        (record.avatar !== null && typeof record.avatar !== 'string') ||
        typeof record.iat !== 'number' ||
        typeof record.exp !== 'number'
    ) {
        return null;
    }
    if (record.exp <= now || record.iat > now + 60_000) return null;
    return {
        sub: record.sub,
        name: record.name,
        avatar: record.avatar,
        iat: record.iat,
        exp: record.exp,
    };
}

export async function signInternalRequest(
    bodyText: string,
    secret: string,
    now = Date.now(),
): Promise<{ 'x-trivia-timestamp': string; 'x-trivia-signature': string }> {
    const timestamp = String(now);
    const key = await importHmacKey(secret);
    const sig = new Uint8Array(
        await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${bodyText}`)),
    );
    return {
        'x-trivia-timestamp': timestamp,
        'x-trivia-signature': toBase64Url(sig),
    };
}

export async function verifyInternalRequest(
    bodyText: string,
    headers: Pick<Headers, 'get'>,
    secret: string,
    now = Date.now(),
    maxSkewMs = 300_000,
): Promise<boolean> {
    const timestamp = headers.get('x-trivia-timestamp') || '';
    const signature = headers.get('x-trivia-signature') || '';
    if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > maxSkewMs) return false;
    const sigBytes = fromBase64Url(signature);
    if (!sigBytes) return false;
    const key = await importHmacKey(secret);
    return crypto.subtle.verify(
        'HMAC',
        key,
        sigBytes as BufferSource,
        encoder.encode(`${timestamp}.${bodyText}`),
    );
}

export const ROOM_CODE_PATTERN = /^[A-Z0-9]{5}$/;
export const UUID_PATTERN = /^[0-9a-f-]{36}$/i;

export function generateRoomCode(): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const bytes = new Uint8Array(8);
    let code = '';
    while (code.length < 5) {
        crypto.getRandomValues(bytes);
        for (let i = 0; i < bytes.length && code.length < 5; i++) {
            // Rejection sampling avoids modulo bias across 36 characters (252 = 36 * 7).
            if (bytes[i] < 252) code += alphabet[bytes[i] % alphabet.length];
        }
    }
    return code;
}
