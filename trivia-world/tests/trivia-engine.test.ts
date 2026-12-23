import { expect, test } from 'bun:test';
import {
    abortLoading,
    beginLoading,
    buildStateView,
    createTriviaRoom,
    evaluateCurrentQuestion,
    markPlayerDisconnected,
    nextTriviaAlarm,
    prepareCurrentQuestion,
    removePlayerByKey,
    resolvePlayerInput,
    restorePlayer,
    startLoadedGame,
    validateStartRequest,
} from '../src/lib/trivia/engine';
import type { Question } from '../src/server/trivia';

const sampleQuestions: Question[] = [
    { question: 'What is 2 + 2?', category: 'science', difficulty: 'easy', correct_answer: '4', incorrect_answers: ['1', '2', '3'] },
    { question: 'Capital of France?', category: 'geography', difficulty: 'medium', correct_answer: 'Paris', incorrect_answers: ['Lyon', 'Nice', 'Marseille'] },
];

test('trivia engine enforces verified identities, scoring, hidden answers, and rematch', () => {
    const now = 1_700_000_000_000;
    const host = resolvePlayerInput(
        { key: 'user:u1', userId: 'u1', name: 'VerifiedHost', avatar: '/api/avatars/u1?v=1' },
        'sock-1',
        { name: 'Forged Name', avatar: 'https://evil.example/a.png' },
    )!;
    expect(host.name).toBe('VerifiedHost');
    expect(host.avatar).toBe('/api/avatars/u1?v=1');

    const room = createTriviaRoom('ABCDE', host, now);
    const guest = resolvePlayerInput({ key: 'guest:g2' }, 'sock-2', { name: 'GuestTwo' })!;
    room.players.push(guest);

    // Non-host cannot start
    expect(validateStartRequest(room, 'sock-2', { amount: 2, timeLimit: 15 }, false)).toEqual({
        ok: false,
        error: 'Only the host can start an existing game.',
    });

    // Host starts
    const startCheck = validateStartRequest(room, 'sock-1', { amount: 2, timeLimit: 15 }, false);
    expect(startCheck.ok).toBe(true);
    if (!startCheck.ok) return;
    beginLoading(room, startCheck.previousPhase, now);
    expect(room.phase).toBe('loading');
    expect(validateStartRequest(room, 'sock-1', { amount: 2, timeLimit: 15 }, false).ok).toBe(false);

    const q1 = startLoadedGame(room, startCheck.settings, sampleQuestions, now + 500)!;
    expect(q1.index).toBe(0);
    expect(q1.endTime).toBe(now + 15_500);
    expect('correct_answer' in q1).toBe(false);

    // Answers & evaluation
    room.players[0].lastAnswer = '4';
    room.players[1].lastAnswer = '3';
    const evaluated = evaluateCurrentQuestion(room, now + 5_000);
    expect(evaluated.evaluated).toBe(true);
    if (!evaluated.evaluated) return;
    expect(evaluated.correctAnswer).toBe('4');
    expect(evaluated.transitionEnd).toBe(now + 8_000);
    expect(room.players[0].score).toBe(1);
    expect(room.players[1].score).toBe(0);
    expect(evaluated.statEvents).toHaveLength(1);
    expect(evaluated.statEvents[0]).toMatchObject({ kind: 'question', userId: 'u1', difficulty: 'easy', correct: true });

    // Reconnect during reveal preserves myAnswer & replaces socketId
    const restored = restorePlayer(room, { key: 'user:u1', userId: 'u1', name: 'VerifiedHost', avatar: '/api/avatars/u1?v=1' }, 'sock-1b', now + 6_000)!;
    expect(restored.replacedSocketId).toBe('sock-1');
    expect(room.host).toBe('sock-1b');
    const state = buildStateView(room, restored.player, now + 6_000);
    expect(state.phase).toBe('reveal');
    expect(state.myAnswer).toBe('4');

    // Advance to question 2, then finish
    room.index++;
    const q2 = prepareCurrentQuestion(room, now + 8_000);
    expect(q2.finished).toBe(false);
    expect(room.players[0].lastAnswer).toBeUndefined();

    room.index++;
    const finished = prepareCurrentQuestion(room, now + 20_000);
    expect(finished.finished).toBe(true);
    if (!finished.finished) return;
    expect(finished.statEvents).toEqual([{ kind: 'game', userId: 'u1', eventId: `game:${room.id}`, won: true }]);
});

test('trivia engine handles disconnect grace period, host migration, loading rollback, and alarm scheduling', () => {
    const now = 1_700_000_000_000;
    const host = resolvePlayerInput({ key: 'guest:g1' }, 's1', { name: 'Host' })!;
    const guest = resolvePlayerInput({ key: 'guest:g2' }, 's2', { name: 'Guest' })!;
    const room = createTriviaRoom('ZXCVB', host, now);
    room.players.push(guest);

    const loadingId = beginLoading(room, 'lobby', now);
    expect(nextTriviaAlarm(room, null)).toBe(now + 20_000);
    expect(abortLoading(room, 'wrong-id', now + 500)).toBe(false);
    expect(abortLoading(room, loadingId, now + 1000)).toBe(true);
    expect(room.phase).toBe('lobby');

    markPlayerDisconnected(room, 's1', now + 2_000);
    expect(nextTriviaAlarm(room, null)).toBe(now + 32_000);
    const removal = removePlayerByKey(room, 'guest:g1', now + 32_000);
    expect(removal.destroyed).toBe(false);
    expect(room.host).toBe('s2');
});
