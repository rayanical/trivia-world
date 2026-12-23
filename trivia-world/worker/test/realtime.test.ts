import {
    env,
    evictDurableObject,
    runDurableObjectAlarm,
    runInDurableObject,
    SELF,
} from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
    signRealtimeTicket,
    type GuessServerMessage,
    type TriviaServerMessage,
} from '../../src/lib/realtime-protocol';

const ORIGIN = 'http://localhost:3000';
const SECRET = 'test-realtime-shared-secret-not-for-production';

type WsClient<T> = {
    ws: WebSocket;
    socketId: string;
    queue: T[];
    send: (msg: unknown) => void;
    next: (predicate?: (msg: T) => boolean, timeoutMs?: number) => Promise<T>;
    close: () => void;
};

async function openWs<T extends { type: string }>(
    url: string,
    headers: Record<string, string> = {},
): Promise<WsClient<T>> {
    const response = await SELF.fetch(url, {
        headers: { Origin: ORIGIN, Upgrade: 'websocket', ...headers },
    });
    expect(response.status).toBe(101);
    const ws = response.webSocket!;
    expect(ws).toBeDefined();
    ws.accept();

    const queue: T[] = [];
    const waiters: Array<{ predicate: (msg: T) => boolean; resolve: (msg: T) => void }> = [];

    ws.addEventListener('message', (event: MessageEvent) => {
        if (typeof event.data !== 'string' || event.data === 'pong') return;
        const parsed = JSON.parse(event.data) as T;
        const idx = waiters.findIndex((w) => w.predicate(parsed));
        if (idx !== -1) {
            const [waiter] = waiters.splice(idx, 1);
            waiter.resolve(parsed);
        } else {
            queue.push(parsed);
        }
    });

    const next = (predicate: (msg: T) => boolean = () => true, timeoutMs = 4000): Promise<T> => {
        const queuedIdx = queue.findIndex(predicate);
        if (queuedIdx !== -1) {
            return Promise.resolve(queue.splice(queuedIdx, 1)[0]);
        }
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
                if (idx !== -1) waiters.splice(idx, 1);
                reject(new Error(`Timed out waiting for message. Buffered: ${JSON.stringify(queue)}`));
            }, timeoutMs);
            const wrappedResolve = (msg: T) => {
                clearTimeout(timer);
                resolve(msg);
            };
            waiters.push({ predicate, resolve: wrappedResolve });
        });
    };

    const connected = (await next((m) => m.type === 'connected')) as T & { socketId: string };
    return {
        ws,
        socketId: connected.socketId,
        queue,
        send: (msg: unknown) => ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)),
        next,
        close: () => {
            try {
                ws.close(1000, 'test done');
            } catch {
                // ignore
            }
        },
    };
}

async function getOutboundCounters(): Promise<{ verifiedStatsCount: number; retryFailCount: number }> {
    const res = await fetch('https://mock-app.internal/test-counters');
    return (await res.json()) as { verifiedStatsCount: number; retryFailCount: number };
}

describe('Cloudflare Worker edge security & authentication', () => {
    it('serves /health, rejects untrusted origins and invalid/expired tickets at edge, and accepts Sec-WebSocket-Protocol auth', async () => {
        const health = await SELF.fetch('https://realtime.local/health');
        expect(health.status).toBe(200);
        expect(await health.json()).toEqual({ ok: true, service: 'trivia-world-realtime' });

        const badOrigin = await SELF.fetch('https://realtime.local/trivia/rooms', {
            method: 'POST',
            headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Eve' }),
        });
        expect(badOrigin.status).toBe(403);

        const badTicket = await SELF.fetch('https://realtime.local/trivia/rooms', {
            method: 'POST',
            headers: {
                Origin: ORIGIN,
                Authorization: 'Bearer forged.ticket',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ name: 'Eve' }),
        });
        expect(badTicket.status).toBe(401);

        const expiredTicket = await signRealtimeTicket(
            { id: 'u1', name: 'Alice', avatar: null },
            SECRET,
            1000,
            Date.now() - 5000,
        );
        const expiredWs = await SELF.fetch('https://realtime.local/trivia/rooms/ABCDE/ws', {
            headers: {
                Origin: ORIGIN,
                Upgrade: 'websocket',
                'Sec-WebSocket-Protocol': `trivia-v1, ticket.${expiredTicket}`,
            },
        });
        expect(expiredWs.status).toBe(401);

        const validTicket = await signRealtimeTicket({ id: 'u2', name: 'Alice', avatar: null }, SECRET);
        const validWs = await SELF.fetch('https://realtime.local/trivia/rooms/ABCDE/ws', {
            headers: {
                Origin: ORIGIN,
                Upgrade: 'websocket',
                'Sec-WebSocket-Protocol': `trivia-v1, ticket.${validTicket}`,
            },
        });
        expect(validWs.status).toBe(101);
        expect(validWs.headers.get('sec-websocket-protocol')).toBe('trivia-v1');
        validWs.webSocket?.accept();
        validWs.webSocket?.close(1000, 'done');
    });
});

describe('TriviaRoom Durable Object: sync, timers, hibernation, real eviction, stats, security', () => {
    it('runs a full authenticated multiplayer game, isolates unjoined spectators, delivers HMAC-signed stats, and survives real DO eviction + WebSocket hibernation', async () => {
        const beforeCounters = await getOutboundCounters();

        const ticket = await signRealtimeTicket(
            { id: 'user-host', name: 'VerifiedHost', avatar: '/api/avatars/user-host?v=1' },
            SECRET,
        );

        const createdRes = await SELF.fetch('https://realtime.local/trivia/rooms', {
            method: 'POST',
            headers: {
                Origin: ORIGIN,
                Authorization: `Bearer ${ticket}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ name: 'Forged Name', avatar: 'https://evil.example/img.png' }),
        });
        expect(createdRes.status).toBe(201);
        const { gameCode } = (await createdRes.json()) as { gameCode: string };

        const host = await openWs<TriviaServerMessage>(`https://realtime.local/trivia/rooms/${gameCode}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, ticket.${ticket}`,
        });
        const guestId = crypto.randomUUID();
        const guest = await openWs<TriviaServerMessage>(`https://realtime.local/trivia/rooms/${gameCode}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, guest.${guestId}`,
        });
        const outsider = await openWs<TriviaServerMessage>(`https://realtime.local/trivia/rooms/${gameCode}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, guest.${crypto.randomUUID()}`,
        });

        outsider.send({ type: 'get-state', gameCode });
        const outsiderErr = await outsider.next((m) => m.type === 'join-error');
        expect(outsiderErr.type === 'join-error' && outsiderErr.message).toContain('join');

        guest.send({ type: 'join-game', gameCode, player: { name: 'GuestPlayer' }, requestId: 'req-join-1' });
        const joinOk = await guest.next((m) => m.type === 'join-success');
        expect(joinOk).toEqual({ type: 'join-success', gameCode, requestId: 'req-join-1' });

        // Verify hibernatable WebSockets + serialized attachments, then trigger REAL workerd eviction!
        const stub = env.TRIVIA_ROOM.get(env.TRIVIA_ROOM.idFromName(gameCode));
        await runInDurableObject(stub, async (_instance, state) => {
            expect(state.getWebSockets().length).toBe(3);
            const hostAtt = state.getWebSockets('user:user-host')[0].deserializeAttachment() as {
                userId: string;
                name: string;
                avatar: string;
            };
            expect(hostAtt.userId).toBe('user-host');
            expect(hostAtt.name).toBe('VerifiedHost');
            expect(hostAtt.avatar).toBe('/api/avatars/user-host?v=1');
        });
        await evictDurableObject(stub, { webSockets: 'hibernate' });

        // Non-host start still rejected after real eviction
        guest.send({ type: 'start-game', gameCode, settings: { amount: 2, timeLimit: 15 } });
        const unauthStart = await guest.next((m) => m.type === 'start-error');
        expect(unauthStart.type === 'start-error' && unauthStart.message).toContain('Only the host');

        // Host starts 2-question timed game
        host.send({ type: 'start-game', gameCode, settings: { amount: 2, timeLimit: 15 } });
        const q1Host = await host.next((m) => m.type === 'question');
        const q1Guest = await guest.next((m) => m.type === 'question');
        expect(q1Host.type === 'question' && q1Host.index).toBe(0);
        expect(q1Guest.type === 'question' && q1Guest.index).toBe(0);
        expect('correct_answer' in q1Host).toBe(false);

        // REAL workerd eviction + WebSocket hibernation MID-QUESTION!
        await evictDurableObject(stub, { webSockets: 'hibernate' });

        // Both players answer after real DO eviction -> SQLite state & hibernated sockets survived intact!
        host.send({ type: 'submit-answer', gameCode, questionIndex: 0, answer: '4' });
        guest.send({ type: 'submit-answer', gameCode, questionIndex: 0, answer: '1' });

        const revealHost = await host.next((m) => m.type === 'question-ended');
        expect(revealHost.type === 'question-ended' && revealHost.correctAnswer).toBe('4');
        expect(
            revealHost.type === 'question-ended' &&
                revealHost.players.map((p) => ({ name: p.name, avatar: p.avatar, score: p.score })),
        ).toEqual([
            { name: 'VerifiedHost', avatar: '/api/avatars/user-host?v=1', score: 1 },
            { name: 'GuestPlayer', avatar: null, score: 0 },
        ]);

        // Reconnect guest during reveal phase & verify state recovery + broadcast to host
        guest.close();
        await host.next(
            (m) => m.type === 'update-players' && m.players.some((p) => p.name === 'GuestPlayer' && p.disconnected),
        );
        const guestReconnected = await openWs<TriviaServerMessage>(
            `https://realtime.local/trivia/rooms/${gameCode}/ws`,
            { 'Sec-WebSocket-Protocol': `trivia-v1, guest.${guestId}` },
        );
        await host.next(
            (m) => m.type === 'update-players' && m.players.some((p) => p.name === 'GuestPlayer' && !p.disconnected),
        );
        guestReconnected.send({ type: 'get-state', gameCode });
        const recovered = await guestReconnected.next((m) => m.type === 'state');
        expect(recovered.type === 'state' && recovered.phase).toBe('reveal');
        expect(recovered.type === 'state' && recovered.myAnswer).toBe('1');

        // Fast-forward reveal transition deadline and fire DO alarm to advance to Question 2
        await runInDurableObject(stub, async (_instance, state) => {
            const rows = state.storage.sql.exec<{ data: string }>('SELECT data FROM room_state WHERE id = 1').toArray();
            const parsed = JSON.parse(rows[0].data);
            parsed.transitionEnd = Date.now() - 10;
            state.storage.sql.exec('UPDATE room_state SET data = ? WHERE id = 1', JSON.stringify(parsed));
        });
        await evictDurableObject(stub, { webSockets: 'hibernate' });
        await runDurableObjectAlarm(stub);

        const q2Host = await host.next((m) => m.type === 'question');
        expect(q2Host.type === 'question' && q2Host.index).toBe(1);

        // Expire Question 2 via DO timer alarm (only host answered)
        host.send({ type: 'submit-answer', gameCode, questionIndex: 1, answer: '4' });
        await runInDurableObject(stub, async (_instance, state) => {
            const rows = state.storage.sql.exec<{ data: string }>('SELECT data FROM room_state WHERE id = 1').toArray();
            const parsed = JSON.parse(rows[0].data);
            parsed.endAt = Date.now() - 10;
            state.storage.sql.exec('UPDATE room_state SET data = ? WHERE id = 1', JSON.stringify(parsed));
        });
        await evictDurableObject(stub, { webSockets: 'hibernate' });
        await runDurableObjectAlarm(stub);

        const reveal2 = await host.next((m) => m.type === 'question-ended');
        expect(reveal2.type === 'question-ended' && reveal2.players[0].score).toBe(2);

        // Advance past reveal 2 -> game-over
        await runInDurableObject(stub, async (_instance, state) => {
            const rows = state.storage.sql.exec<{ data: string }>('SELECT data FROM room_state WHERE id = 1').toArray();
            const parsed = JSON.parse(rows[0].data);
            parsed.transitionEnd = Date.now() - 10;
            state.storage.sql.exec('UPDATE room_state SET data = ? WHERE id = 1', JSON.stringify(parsed));
        });
        await evictDurableObject(stub, { webSockets: 'hibernate' });
        await runDurableObjectAlarm(stub);

        const gameOver = await host.next((m) => m.type === 'game-over');
        expect(gameOver.type === 'game-over' && gameOver.players[0].score).toBe(2);

        // Verify HMAC-signed internal stats were delivered (2 questions + 1 game)
        const afterCounters = await getOutboundCounters();
        expect(afterCounters.verifiedStatsCount - beforeCounters.verifiedStatsCount).toBeGreaterThanOrEqual(3);

        // Verify Rematch preserves settings and resets scores
        host.send({ type: 'rematch-game', gameCode });
        const rematchQ1 = await host.next((m) => m.type === 'question');
        expect(rematchQ1.type === 'question' && rematchQ1.index).toBe(0);
        host.send({ type: 'get-state', gameCode });
        const rematchState = await host.next((m) => m.type === 'state');
        expect(rematchState.type === 'state' && rematchState.players.map((p) => p.score)).toEqual([0, 0]);
        expect(rematchState.type === 'state' && rematchState.settings).toMatchObject({ amount: 2, timeLimit: 15 });

        // Verify outsider never received private room broadcasts
        expect(
            outsider.queue.some((m) => m.type === 'question' || m.type === 'question-ended' || m.type === 'game-over'),
        ).toBe(false);

        host.close();
        guestReconnected.close();
        outsider.close();
    });

    it('enforces 30s disconnect removal with host migration, message size limits, and leave cleanup', async () => {
        const hostId = crypto.randomUUID();
        const guestId = crypto.randomUUID();
        const res = await SELF.fetch('https://realtime.local/trivia/rooms', {
            method: 'POST',
            headers: { Origin: ORIGIN, 'X-Guest-Id': hostId, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Host' }),
        });
        const { gameCode } = (await res.json()) as { gameCode: string };

        const host = await openWs<TriviaServerMessage>(`https://realtime.local/trivia/rooms/${gameCode}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, guest.${hostId}`,
        });
        const guest = await openWs<TriviaServerMessage>(`https://realtime.local/trivia/rooms/${gameCode}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, guest.${guestId}`,
        });
        guest.send({ type: 'join-game', gameCode, player: { name: 'Guest' } });
        await guest.next((m) => m.type === 'join-success');

        guest.send('x'.repeat(20_000));
        const tooLarge = await guest.next((m) => m.type === 'error');
        expect(tooLarge.type === 'error' && tooLarge.message).toContain('large');

        host.close();
        await guest.next((m) => m.type === 'update-players' && m.players[0].disconnected);

        const stub = env.TRIVIA_ROOM.get(env.TRIVIA_ROOM.idFromName(gameCode));
        await runInDurableObject(stub, async (_instance, state) => {
            const rows = state.storage.sql.exec<{ data: string }>('SELECT data FROM room_state WHERE id = 1').toArray();
            const parsed = JSON.parse(rows[0].data);
            parsed.players[0].removeAt = Date.now() - 10;
            state.storage.sql.exec('UPDATE room_state SET data = ? WHERE id = 1', JSON.stringify(parsed));
        });
        await evictDurableObject(stub, { webSockets: 'hibernate' });
        await runDurableObjectAlarm(stub);

        const afterHostLeft = await guest.next((m) => m.type === 'update-players' && m.players.length === 1);
        expect(afterHostLeft.type === 'update-players' && afterHostLeft.players[0].id).toBe(guest.socketId);

        guest.send({ type: 'get-state', gameCode });
        const stateMsg = await guest.next((m) => m.type === 'state');
        expect(stateMsg.type === 'state' && stateMsg.host).toBe(guest.socketId);

        guest.send({ type: 'leave-game', gameCode });
        guest.send({ type: 'get-state', gameCode });
        const gone = await guest.next((m) => m.type === 'join-error');
        expect(gone.type === 'join-error' && gone.message).toContain('not found');

        guest.close();
    });

    it('measures low-latency synchronized WebSocket message round trips', async () => {
        const hostId = crypto.randomUUID();
        const res = await SELF.fetch('https://realtime.local/trivia/rooms', {
            method: 'POST',
            headers: { Origin: ORIGIN, 'X-Guest-Id': hostId, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'LatencyHost' }),
        });
        const { gameCode } = (await res.json()) as { gameCode: string };
        const host = await openWs<TriviaServerMessage>(`https://realtime.local/trivia/rooms/${gameCode}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, guest.${hostId}`,
        });

        const samples: number[] = [];
        for (let i = 0; i < 20; i++) {
            const start = performance.now();
            host.send({ type: 'set-ready', gameCode, ready: i % 2 === 0 });
            await host.next((m) => m.type === 'update-players');
            samples.push(performance.now() - start);
        }
        samples.sort((a, b) => a - b);
        const p95 = samples[Math.floor(samples.length * 0.95)];
        expect(p95).toBeLessThan(50);

        host.close();
    });

    it('handles replaced tabs, loading rollback, stats retry + stats-error, rate limiting, and 2h idle expiry without alarm spin loop', async () => {
        const beforeCounters = await getOutboundCounters();

        const ticket = await signRealtimeTicket({ id: 'u-retry', name: 'RetryUser', avatar: null }, SECRET);
        const res = await SELF.fetch('https://realtime.local/trivia/rooms', {
            method: 'POST',
            headers: { Origin: ORIGIN, Authorization: `Bearer ${ticket}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'RetryUser' }),
        });
        const { gameCode } = (await res.json()) as { gameCode: string };
        const tab1 = await openWs<TriviaServerMessage>(`https://realtime.local/trivia/rooms/${gameCode}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, ticket.${ticket}`,
        });
        const tab2 = await openWs<TriviaServerMessage>(`https://realtime.local/trivia/rooms/${gameCode}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, ticket.${ticket}`,
        });
        const replacedMsg = await tab1.next((m) => m.type === 'join-error');
        expect(replacedMsg.type === 'join-error' && replacedMsg.message).toContain('another connection');

        tab2.send({ type: 'start-game', gameCode, settings: { amount: 1, category: 'history', difficulty: 'hard', timeLimit: null } });
        const startErr = await tab2.next((m) => m.type === 'start-error');
        expect(startErr.type === 'start-error' && startErr.message).toContain('unavailable');
        tab2.send({ type: 'get-state', gameCode });
        const rolledBack = await tab2.next((m) => m.type === 'state');
        expect(rolledBack.type === 'state' && rolledBack.phase).toBe('lobby');

        tab2.send({ type: 'start-game', gameCode, settings: { amount: 1, category: 'music', difficulty: 'medium', timeLimit: null } });
        await tab2.next((m) => m.type === 'question');
        tab2.send({ type: 'submit-answer', gameCode, questionIndex: 0, answer: '4' });
        await tab2.next((m) => m.type === 'question-ended');

        const stub = env.TRIVIA_ROOM.get(env.TRIVIA_ROOM.idFromName(gameCode));
        for (let i = 0; i < 5; i++) {
            await runInDurableObject(stub, async (_instance, state) => {
                state.storage.sql.exec('UPDATE pending_stats SET next_retry_at = ?', Date.now() - 10);
            });
            await runDurableObjectAlarm(stub);
        }
        const statsErr = await tab2.next((m) => m.type === 'stats-error');
        expect(statsErr.type === 'stats-error' && statsErr.message).toContain('statistics');
        const afterCounters = await getOutboundCounters();
        expect(afterCounters.retryFailCount - beforeCounters.retryFailCount).toBeGreaterThanOrEqual(5);

        for (let i = 0; i < 185; i++) {
            tab2.send({ type: 'set-ready', gameCode, ready: i % 2 === 0 });
        }
        const limited = await tab2.next((m) => m.type === 'error' && m.message.includes('Too many'));
        expect(limited.type === 'error' && limited.message).toContain('Too many');

        // 2h idle expiry with an open socket closes room and clears alarm (no 50ms spin loop)
        await runInDurableObject(stub, async (_instance, state) => {
            const rows = state.storage.sql.exec<{ data: string }>('SELECT data FROM room_state WHERE id = 1').toArray();
            const parsed = JSON.parse(rows[0].data);
            parsed.lastActivityAt = Date.now() - 3 * 60 * 60 * 1000;
            state.storage.sql.exec('UPDATE room_state SET data = ? WHERE id = 1', JSON.stringify(parsed));
        });
        await evictDurableObject(stub, { webSockets: 'hibernate' });
        await runDurableObjectAlarm(stub);
        await runInDurableObject(stub, async (_instance, state) => {
            expect(await state.storage.getAlarm()).toBeNull();
            expect(state.storage.sql.exec('SELECT data FROM room_state WHERE id = 1').toArray()).toHaveLength(0);
        });

        tab1.close();
        tab2.close();
    });
});

describe('GuessRoom Durable Object: secret isolation, real eviction + hibernation, reconnect, abandon', () => {
    it('runs a full 2-player Guess Who lifecycle and preserves secrets and receipts across real DO eviction', async () => {
        const aliceId = crypto.randomUUID();
        const bobId = crypto.randomUUID();
        const eveId = crypto.randomUUID();

        const createdRes = await SELF.fetch('https://realtime.local/guess/rooms', {
            method: 'POST',
            headers: { Origin: ORIGIN, 'X-Guest-Id': aliceId, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Alice', fresh: true }),
        });
        expect(createdRes.status).toBe(201);
        const createdData = (await createdRes.json()) as { state: { code: string } };
        const code = createdData.state.code;

        const alice = await openWs<GuessServerMessage>(`https://realtime.local/guess/rooms/${code}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, guest.${aliceId}`,
        });
        const bob = await openWs<GuessServerMessage>(`https://realtime.local/guess/rooms/${code}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, guest.${bobId}`,
        });
        const eve = await openWs<GuessServerMessage>(`https://realtime.local/guess/rooms/${code}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, guest.${eveId}`,
        });

        const act = async (
            client: WsClient<GuessServerMessage>,
            action: unknown,
            version?: number,
            requestId = crypto.randomUUID(),
        ) => {
            client.send({
                type: 'guess-action',
                request: { requestId, code, version, action },
            });
            const ack = await client.next((m) => m.type === 'guess-ack' && m.requestId === requestId);
            if (ack.type !== 'guess-ack') throw new Error('Unexpected message');
            return ack.reply;
        };

        let state = (await act(bob, { type: 'join', name: 'Bob' })).state!;
        expect(state.players.map((p) => p.ready)).toEqual([true, false]);
        expect((await act(eve, { type: 'join', name: 'Eve' })).error).toContain('full');
        expect((await act(eve, { type: 'state' })).state).toBeUndefined();

        expect((await act(bob, { type: 'start' }, state.version)).error).toContain('host');
        state = (await act(alice, { type: 'start' }, state.version)).state!;
        expect(state.board).toHaveLength(20);

        const aliceSecret = state.board[0].id;
        const bobSecret = state.board[1].id;
        state = (await act(alice, { type: 'select', cardId: aliceSecret }, state.version)).state!;
        const bobView = (await act(bob, { type: 'state' })).state!;
        expect(bobView.secretId).toBeNull();
        expect(bobView.revealedSecrets).toEqual([]);
        state = (await act(bob, { type: 'select', cardId: bobSecret }, state.version)).state!;

        const beforeVersion = state.version;
        expect((await act(alice, { type: 'end-turn' }, beforeVersion - 1)).error).toContain('changed');

        const dupReqId = crypto.randomUUID();
        const firstEnd = await act(alice, { type: 'end-turn' }, beforeVersion, dupReqId);

        // REAL workerd eviction + WebSocket hibernation mid-round!
        const stub = env.GUESS_ROOM.get(env.GUESS_ROOM.idFromName(code));
        await evictDurableObject(stub, { webSockets: 'hibernate' });

        const secondEnd = await act(alice, { type: 'end-turn' }, beforeVersion, dupReqId);
        expect(secondEnd.state?.version).toBe(firstEnd.state?.version);
        expect(secondEnd.state?.turnId).toBe(state.meId);

        alice.close();
        await bob.next((m) => m.type === 'guess-state' && m.state.players.some((p) => !p.connected));
        const aliceReturned = await openWs<GuessServerMessage>(`https://realtime.local/guess/rooms/${code}/ws`, {
            'Sec-WebSocket-Protocol': `trivia-v1, guest.${aliceId}`,
        });
        const restored = (await act(aliceReturned, { type: 'state' })).state!;
        expect(restored.secretId).toBe(aliceSecret);
        expect(restored.players.every((p) => p.connected)).toBe(true);

        const finished = (await act(bob, { type: 'guess', cardId: aliceSecret }, restored.version)).state!;
        expect(finished.phase).toBe('finished');
        expect(finished.revealedSecrets).toHaveLength(2);

        const lobby = (await act(aliceReturned, { type: 'return-lobby' }, finished.version)).state!;
        expect(lobby.phase).toBe('lobby');
        expect(lobby.secretId).toBeNull();

        const round2 = (await act(aliceReturned, { type: 'start' }, lobby.version)).state!;
        expect(round2.round).toBe(2);

        await act(aliceReturned, { type: 'leave' });
        const abandoned = (await act(bob, { type: 'state' })).state!;
        expect(abandoned.phase).toBe('abandoned');

        const freshRes = await SELF.fetch('https://realtime.local/guess/rooms', {
            method: 'POST',
            headers: { Origin: ORIGIN, 'X-Guest-Id': bobId, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Bob', fresh: true, previousCode: code }),
        });
        expect(freshRes.status).toBe(201);
        const fresh = (await freshRes.json()) as { state: { code: string; phase: string } };
        expect(fresh.state.code).not.toBe(code);
        expect(fresh.state.phase).toBe('lobby');
        expect((await act(eve, { type: 'state' })).error).toContain('ended');

        aliceReturned.close();
        bob.close();
        eve.close();
    });
});
