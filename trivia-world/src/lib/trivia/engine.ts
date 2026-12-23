import { categories, shuffle, type Question } from '../../server/trivia';
import type {
    InternalStatEvent,
    TriviaPhase,
    TriviaPlayerView,
    TriviaQuestionView,
    TriviaSettings,
    TriviaStateView,
    VerifiedIdentity,
} from '../realtime-protocol';

export const DISCONNECT_GRACE_MS = 30_000;
export const REVEAL_DURATION_MS = 3_000;
export const LOADING_TIMEOUT_MS = 20_000;
export const IDLE_ROOM_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_PLAYERS = 8;

export type TriviaPlayer = {
    id: string;
    key: string;
    userId?: string;
    name: string;
    avatar: string | null;
    score: number;
    ready: boolean;
    lastAnswer?: string;
    disconnected: boolean;
    removeAt: number | null;
};

export type TriviaRoomState = {
    code: string;
    id: string;
    players: TriviaPlayer[];
    host: string;
    settings?: TriviaSettings;
    questions?: Question[];
    index: number;
    phase: TriviaPhase;
    loadingFrom?: 'lobby' | 'finished';
    loadingId?: string;
    loadingDeadline: number | null;
    answers: string[];
    endAt: number | null;
    correctAnswer?: string;
    transitionEnd: number | null;
    lastActivityAt: number;
};

export function resolvePlayerInput(
    identity: VerifiedIdentity,
    socketId: string,
    payload: { name?: unknown; avatar?: unknown } | undefined,
): TriviaPlayer | null {
    const rawName = identity.userId
        ? identity.name || ''
        : typeof payload?.name === 'string'
        ? payload.name.trim()
        : '';
    if (!rawName || rawName.length > 100) return null;
    return {
        id: socketId,
        key: identity.key,
        userId: identity.userId,
        name: rawName.slice(0, 15),
        avatar: identity.userId ? identity.avatar ?? null : null,
        score: 0,
        ready: false,
        disconnected: false,
        removeAt: null,
    };
}

export function createTriviaRoom(
    code: string,
    hostPlayer: TriviaPlayer,
    now = Date.now(),
    awaitingInitialSocket = false,
): TriviaRoomState {
    const host: TriviaPlayer = {
        ...hostPlayer,
        ready: true,
        disconnected: awaitingInitialSocket,
        removeAt: awaitingInitialSocket ? now + DISCONNECT_GRACE_MS : null,
    };
    return {
        code,
        id: crypto.randomUUID(),
        players: [host],
        host: host.id,
        index: 0,
        phase: 'lobby',
        loadingDeadline: null,
        answers: [],
        endAt: null,
        transitionEnd: null,
        lastActivityAt: now,
    };
}

export function publicPlayers(game: TriviaRoomState): TriviaPlayerView[] {
    return game.players.map((p) => ({
        id: p.id,
        name: p.name,
        score: p.score,
        avatar: p.avatar,
        answered: Boolean(p.lastAnswer),
        disconnected: Boolean(p.disconnected),
        ready: p.ready,
    }));
}

export function publicQuestion(game: TriviaRoomState): TriviaQuestionView {
    const question = game.questions![game.index];
    return {
        index: game.index,
        question: question.question,
        category: question.category,
        difficulty: question.difficulty,
        all_answers: game.answers,
        timeLimit: game.settings?.timeLimit,
        endTime: game.endAt,
    };
}

export function buildStateView(game: TriviaRoomState, player: TriviaPlayer, now = Date.now()): TriviaStateView {
    return {
        phase: game.phase,
        loadingFrom: game.loadingFrom,
        host: game.host,
        settings: game.settings,
        players: publicPlayers(game),
        question: game.phase === 'question' || game.phase === 'reveal' ? publicQuestion(game) : undefined,
        timeLeft: game.endAt ? Math.max(0, Math.ceil((game.endAt - now) / 1000)) : null,
        myAnswer: player.lastAnswer,
    };
}

export function restorePlayer(
    game: TriviaRoomState,
    identity: VerifiedIdentity,
    socketId: string,
    now = Date.now(),
): { player: TriviaPlayer; changed: boolean; replacedSocketId: string | null } | null {
    const player = game.players.find((p) => p.key === identity.key);
    if (!player) return null;
    const replacedSocketId = player.id !== socketId ? player.id : null;
    const changed = replacedSocketId !== null || player.disconnected || player.removeAt !== null;
    if (replacedSocketId !== null) {
        if (game.host === player.id) game.host = socketId;
        player.id = socketId;
    }
    if (identity.userId && identity.name) {
        player.name = identity.name.slice(0, 15);
        player.avatar = identity.avatar ?? null;
    }
    player.disconnected = false;
    player.removeAt = null;
    game.lastActivityAt = now;
    return { player, changed, replacedSocketId };
}

export function markPlayerDisconnected(
    game: TriviaRoomState,
    socketId: string,
    now = Date.now(),
): TriviaPlayer | null {
    const player = game.players.find((p) => p.id === socketId && !p.disconnected);
    if (!player) return null;
    player.disconnected = true;
    player.removeAt = now + DISCONNECT_GRACE_MS;
    game.lastActivityAt = now;
    return player;
}

export function removePlayerByKey(
    game: TriviaRoomState,
    key: string,
    now = Date.now(),
): { removed: boolean; destroyed: boolean; shouldEvaluate: boolean } {
    const player = game.players.find((p) => p.key === key);
    if (!player) return { removed: false, destroyed: false, shouldEvaluate: false };
    game.players = game.players.filter((p) => p !== player);
    game.lastActivityAt = now;
    if (game.players.length === 0) {
        return { removed: true, destroyed: true, shouldEvaluate: false };
    }
    if (game.host === player.id) {
        game.host = game.players[0].id;
    }
    const shouldEvaluate =
        game.phase === 'question' && game.players.every((p) => p.disconnected || Boolean(p.lastAnswer));
    return { removed: true, destroyed: false, shouldEvaluate };
}

export function validateStartRequest(
    game: TriviaRoomState,
    socketId: string,
    incomingSettings: Partial<TriviaSettings> | undefined,
    rematch: boolean,
): { ok: true; settings: TriviaSettings; previousPhase: 'lobby' | 'finished' } | { ok: false; error: string } {
    if (game.host !== socketId) return { ok: false, error: 'Only the host can start an existing game.' };
    if (game.phase !== 'lobby' && game.phase !== 'finished') {
        return { ok: false, error: 'A game is already running.' };
    }
    if (rematch && (game.phase !== 'finished' || !game.settings)) {
        return { ok: false, error: 'Finish this game before starting a rematch.' };
    }
    const raw: Partial<TriviaSettings> = (rematch ? game.settings : incomingSettings) || {};
    const amount = raw.amount ?? 10;
    const timeLimit = raw.timeLimit === undefined ? 15 : raw.timeLimit;
    if (!Number.isInteger(amount) || amount < 1 || amount > 50) {
        return { ok: false, error: 'Question count must be 1–50.' };
    }
    if (raw.category && !categories.includes(raw.category)) {
        return { ok: false, error: 'Invalid category.' };
    }
    if (raw.difficulty && !['easy', 'medium', 'hard'].includes(raw.difficulty)) {
        return { ok: false, error: 'Invalid difficulty.' };
    }
    if (timeLimit !== null && (!Number.isInteger(timeLimit) || timeLimit < 5 || timeLimit > 120)) {
        return { ok: false, error: 'Time limit must be 5–120 seconds.' };
    }
    return {
        ok: true,
        settings: {
            category: raw.category || undefined,
            difficulty: raw.difficulty || undefined,
            amount,
            timeLimit,
        },
        previousPhase: game.phase,
    };
}

export function beginLoading(
    game: TriviaRoomState,
    previousPhase: 'lobby' | 'finished',
    now = Date.now(),
): string {
    const loadingId = crypto.randomUUID();
    game.loadingFrom = previousPhase;
    game.loadingId = loadingId;
    game.phase = 'loading';
    game.loadingDeadline = now + LOADING_TIMEOUT_MS;
    game.lastActivityAt = now;
    return loadingId;
}

export function abortLoading(game: TriviaRoomState, expectedLoadingId?: string, now = Date.now()): boolean {
    if (game.phase !== 'loading') return false;
    if (expectedLoadingId && game.loadingId !== expectedLoadingId) return false;
    game.phase = game.loadingFrom ?? 'lobby';
    delete game.loadingFrom;
    delete game.loadingId;
    game.loadingDeadline = null;
    game.lastActivityAt = now;
    return true;
}

export function startLoadedGame(
    game: TriviaRoomState,
    settings: TriviaSettings,
    questions: Question[],
    now = Date.now(),
): TriviaQuestionView | null {
    game.id = crypto.randomUUID();
    game.settings = settings;
    game.questions = questions;
    game.index = 0;
    delete game.loadingFrom;
    delete game.loadingId;
    game.loadingDeadline = null;
    for (const player of game.players) {
        player.score = 0;
        player.ready = false;
        delete player.lastAnswer;
    }
    return prepareCurrentQuestion(game, now).question;
}

export function prepareCurrentQuestion(
    game: TriviaRoomState,
    now = Date.now(),
): { finished: true; question: null; statEvents: InternalStatEvent[] } | { finished: false; question: TriviaQuestionView; statEvents: [] } {
    const question = game.questions?.[game.index];
    game.lastActivityAt = now;
    if (!question) {
        game.phase = 'finished';
        for (const player of game.players) player.ready = false;
        game.endAt = null;
        game.transitionEnd = null;
        const max = Math.max(...game.players.map((p) => p.score));
        const statEvents: InternalStatEvent[] = [];
        for (const player of game.players) {
            if (player.userId) {
                statEvents.push({
                    kind: 'game',
                    userId: player.userId,
                    eventId: `game:${game.id}`,
                    won: player.score === max,
                });
            }
        }
        return { finished: true, question: null, statEvents };
    }
    game.phase = 'question';
    delete game.correctAnswer;
    game.transitionEnd = null;
    game.answers = shuffle([...question.incorrect_answers, question.correct_answer]);
    for (const player of game.players) delete player.lastAnswer;
    game.endAt = game.settings?.timeLimit ? now + game.settings.timeLimit * 1000 : null;
    return { finished: false, question: publicQuestion(game), statEvents: [] };
}

export function evaluateCurrentQuestion(
    game: TriviaRoomState,
    now = Date.now(),
): { evaluated: false } | { evaluated: true; correctAnswer: string; transitionEnd: number; statEvents: InternalStatEvent[] } {
    if (game.phase !== 'question') return { evaluated: false };
    const question = game.questions?.[game.index];
    if (!question) return { evaluated: false };
    game.phase = 'reveal';
    const statEvents: InternalStatEvent[] = [];
    for (const player of game.players) {
        const correct = player.lastAnswer === question.correct_answer;
        if (correct) player.score++;
        if (player.userId && player.lastAnswer) {
            statEvents.push({
                kind: 'question',
                userId: player.userId,
                eventId: `question:${game.id}:${game.index}`,
                difficulty: question.difficulty,
                correct,
            });
        }
    }
    game.correctAnswer = question.correct_answer;
    game.endAt = null;
    game.transitionEnd = now + REVEAL_DURATION_MS;
    game.lastActivityAt = now;
    return {
        evaluated: true,
        correctAnswer: game.correctAnswer,
        transitionEnd: game.transitionEnd,
        statEvents,
    };
}

export function nextTriviaAlarm(game: TriviaRoomState | null, earliestPendingStatRetry: number | null): number | null {
    const deadlines: number[] = [];
    if (earliestPendingStatRetry !== null) deadlines.push(earliestPendingStatRetry);
    if (game) {
        if (game.phase === 'loading' && game.loadingDeadline !== null) deadlines.push(game.loadingDeadline);
        if (game.phase === 'question' && game.endAt !== null) deadlines.push(game.endAt);
        if (game.phase === 'reveal' && game.transitionEnd !== null) deadlines.push(game.transitionEnd);
        for (const player of game.players) {
            if (player.removeAt !== null) deadlines.push(player.removeAt);
        }
        deadlines.push(game.lastActivityAt + IDLE_ROOM_TTL_MS);
    }
    return deadlines.length ? Math.min(...deadlines) : null;
}
