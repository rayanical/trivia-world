import { DurableObject } from 'cloudflare:workers';
import {
    signInternalRequest,
    type InternalStatEvent,
    type TriviaServerMessage,
    type TriviaSettings,
    type VerifiedIdentity,
} from '../../src/lib/realtime-protocol';
import {
    abortLoading,
    beginLoading,
    buildStateView,
    createTriviaRoom,
    evaluateCurrentQuestion,
    IDLE_ROOM_TTL_MS,
    markPlayerDisconnected,
    MAX_PLAYERS,
    nextTriviaAlarm,
    prepareCurrentQuestion,
    publicPlayers,
    removePlayerByKey,
    resolvePlayerInput,
    restorePlayer,
    startLoadedGame,
    validateStartRequest,
    type TriviaRoomState,
} from '../../src/lib/trivia/engine';
import { fetchQuestions } from '../../src/server/trivia';
import {
    checkRateLimit,
    MAX_WS_MESSAGE_BYTES,
    type Env,
    type SocketAttachment,
} from './env';

type PendingStatRow = {
    id: string;
    payload: string;
    attempts: number;
    next_retry_at: number;
};

export class TriviaRoom extends DurableObject<Env> {
    private room: TriviaRoomState | null | undefined = undefined;
    private flushingStats = false;

    constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        // Handle lightweight heartbeat pings at the edge without waking the Durable Object.
        this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
        this.ctx.blockConcurrencyWhile(async () => {
            this.ctx.storage.sql.exec(`
                CREATE TABLE IF NOT EXISTS room_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS pending_stats (
                    id TEXT PRIMARY KEY,
                    payload TEXT NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    next_retry_at INTEGER NOT NULL
                );
            `);
        });
    }

    private loadRoom(): TriviaRoomState | null {
        if (this.room !== undefined) return this.room;
        const rows = this.ctx.storage.sql.exec<{ data: string }>('SELECT data FROM room_state WHERE id = 1').toArray();
        this.room = rows.length ? (JSON.parse(rows[0].data) as TriviaRoomState) : null;
        return this.room;
    }

    private saveRoom(room: TriviaRoomState): void {
        this.room = room;
        this.ctx.storage.sql.exec(
            'INSERT OR REPLACE INTO room_state (id, data) VALUES (1, ?)',
            JSON.stringify(room),
        );
    }

    private deleteRoom(): void {
        this.room = null;
        this.ctx.storage.sql.exec('DELETE FROM room_state WHERE id = 1');
    }

    private earliestPendingStatRetry(): number | null {
        const rows = this.ctx.storage.sql
            .exec<{ min_retry: number | null }>('SELECT MIN(next_retry_at) AS min_retry FROM pending_stats')
            .toArray();
        return rows.length && typeof rows[0].min_retry === 'number' ? rows[0].min_retry : null;
    }

    private async syncAlarm(): Promise<void> {
        const room = this.loadRoom();
        const next = nextTriviaAlarm(room, this.earliestPendingStatRetry());
        if (next === null) {
            await this.ctx.storage.deleteAlarm();
        } else {
            await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, next));
        }
    }

    private send(ws: WebSocket, message: TriviaServerMessage): void {
        try {
            ws.send(JSON.stringify(message));
        } catch {
            // Socket closed before send; webSocketClose handles cleanup.
        }
    }

    private broadcast(message: TriviaServerMessage, roomOverride?: TriviaRoomState | null): void {
        const room = roomOverride === undefined ? this.loadRoom() : roomOverride;
        if (!room) return;
        const memberSocketIds = new Set(room.players.map((p) => p.id));
        const encoded = JSON.stringify(message);
        for (const ws of this.ctx.getWebSockets()) {
            const att = ws.deserializeAttachment() as SocketAttachment | null;
            if (!att || !memberSocketIds.has(att.socketId)) continue;
            try {
                ws.send(encoded);
            } catch {
                // Ignore broken sockets; close callback will reconcile membership.
            }
        }
    }

    private closeReplacedSockets(playerKey: string, currentSocketId: string): void {
        for (const ws of this.ctx.getWebSockets(playerKey)) {
            const att = ws.deserializeAttachment() as SocketAttachment | null;
            if (!att || att.socketId === currentSocketId) continue;
            this.send(ws, { type: 'join-error', message: 'Your player joined from another connection.' });
            try {
                ws.close(4002, 'Replaced');
            } catch {
                // Already closing.
            }
        }
    }

    private enqueueStats(events: InternalStatEvent[]): void {
        if (!events.length) return;
        const id = crypto.randomUUID();
        const payload = JSON.stringify({ events });
        // Schedule fallback alarm 15s out so immediate waitUntil flush does not race a 50ms alarm.
        const fallbackRetryAt = Date.now() + 15_000;
        this.ctx.storage.sql.exec(
            'INSERT INTO pending_stats (id, payload, attempts, next_retry_at) VALUES (?, ?, 0, ?)',
            id,
            payload,
            fallbackRetryAt,
        );
        this.ctx.waitUntil(this.flushPendingStats(true));
    }

    private async flushPendingStats(immediate = false): Promise<void> {
        if (this.flushingStats) return;
        this.flushingStats = true;
        try {
            const now = Date.now();
            const rows = immediate
                ? this.ctx.storage.sql
                      .exec<PendingStatRow>(
                          'SELECT id, payload, attempts, next_retry_at FROM pending_stats WHERE attempts = 0 OR next_retry_at <= ? ORDER BY next_retry_at ASC LIMIT 20',
                          now,
                      )
                      .toArray()
                : this.ctx.storage.sql
                      .exec<PendingStatRow>(
                          'SELECT id, payload, attempts, next_retry_at FROM pending_stats WHERE next_retry_at <= ? ORDER BY next_retry_at ASC LIMIT 20',
                          now,
                      )
                      .toArray();
            if (!rows.length) return;

            const apiUrl = this.env.APP_API_URL?.replace(/\/$/, '');
            const secret = this.env.REALTIME_SHARED_SECRET;
            if (!apiUrl || !secret) return;

            const retryDelaysMs = [5_000, 30_000, 120_000, 600_000];
            let failedPermanently = false;
            for (const row of rows) {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 10_000);
                try {
                    const headers = await signInternalRequest(row.payload, secret);
                    const response = await fetch(`${apiUrl}/api/internal/stats`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', ...headers },
                        body: row.payload,
                        signal: controller.signal,
                    });
                    if (response.ok) {
                        this.ctx.storage.sql.exec('DELETE FROM pending_stats WHERE id = ?', row.id);
                        continue;
                    }
                    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
                        this.ctx.storage.sql.exec('DELETE FROM pending_stats WHERE id = ?', row.id);
                        failedPermanently = true;
                        continue;
                    }
                    throw new Error(`HTTP ${response.status}`);
                } catch {
                    const nextAttempt = row.attempts + 1;
                    if (nextAttempt >= 5) {
                        this.ctx.storage.sql.exec('DELETE FROM pending_stats WHERE id = ?', row.id);
                        failedPermanently = true;
                    } else {
                        const delay = retryDelaysMs[Math.min(nextAttempt - 1, retryDelaysMs.length - 1)];
                        this.ctx.storage.sql.exec(
                            'UPDATE pending_stats SET attempts = ?, next_retry_at = ? WHERE id = ?',
                            nextAttempt,
                            Date.now() + delay,
                            row.id,
                        );
                    }
                } finally {
                    clearTimeout(timer);
                }
            }
            if (failedPermanently) {
                this.broadcast({ type: 'stats-error', message: 'Some statistics could not be saved.' });
            }
            await this.syncAlarm();
        } finally {
            this.flushingStats = false;
        }
    }

    private async evaluateAndBroadcast(room: TriviaRoomState, now = Date.now()): Promise<void> {
        const result = evaluateCurrentQuestion(room, now);
        if (!result.evaluated) return;
        this.saveRoom(room);
        this.enqueueStats(result.statEvents);
        this.broadcast({
            type: 'question-ended',
            correctAnswer: result.correctAnswer,
            players: publicPlayers(room),
            transitionEnd: result.transitionEnd,
        });
        await this.syncAlarm();
    }

    private async advanceQuestion(room: TriviaRoomState, now = Date.now()): Promise<void> {
        room.index += 1;
        const next = prepareCurrentQuestion(room, now);
        this.saveRoom(room);
        if (next.finished) {
            this.enqueueStats(next.statEvents);
            this.broadcast({ type: 'game-over', players: publicPlayers(room) });
        } else {
            this.broadcast({ type: 'update-players', players: publicPlayers(room) });
            this.broadcast({ type: 'question', ...next.question });
        }
        await this.syncAlarm();
    }

    private async handleStart(
        ws: WebSocket,
        attachment: SocketAttachment,
        incomingSettings: Partial<TriviaSettings> | undefined,
        rematch: boolean,
    ): Promise<void> {
        const room = this.loadRoom();
        if (!room) {
            this.send(ws, { type: 'start-error', message: 'Only the host can start an existing game.' });
            return;
        }
        const check = validateStartRequest(room, attachment.socketId, incomingSettings, rematch);
        if (!check.ok) {
            this.send(ws, { type: 'start-error', message: check.error });
            return;
        }
        const loadingId = beginLoading(room, check.previousPhase);
        this.saveRoom(room);
        await this.syncAlarm();
        this.broadcast({ type: 'game-preparing', rematch: check.previousPhase === 'finished' });

        try {
            const questions = await fetchQuestions(
                check.settings.amount,
                check.settings.category,
                check.settings.difficulty,
            );
            const latest = this.loadRoom();
            if (!latest || latest.phase !== 'loading' || latest.loadingId !== loadingId) return;
            const firstQuestion = startLoadedGame(latest, check.settings, questions);
            this.saveRoom(latest);
            this.broadcast({ type: 'game-started', settings: check.settings });
            this.broadcast({ type: 'update-players', players: publicPlayers(latest) });
            if (firstQuestion) {
                this.broadcast({ type: 'question', ...firstQuestion });
            } else {
                this.broadcast({ type: 'game-over', players: publicPlayers(latest) });
            }
            await this.syncAlarm();
        } catch (error) {
            const latest = this.loadRoom();
            if (!latest || !abortLoading(latest, loadingId)) return;
            this.saveRoom(latest);
            await this.syncAlarm();
            this.broadcast({
                type: 'start-error',
                message: error instanceof Error ? error.message : 'Failed to fetch questions.',
            });
        }
    }

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);

        if (request.method === 'POST' && url.pathname === '/init') {
            const existing = this.loadRoom();
            if (existing) {
                return Response.json({ error: 'Room already exists.' }, { status: 409 });
            }
            const body = (await request.json()) as {
                code: string;
                identity: VerifiedIdentity;
                payload?: { name?: unknown; avatar?: unknown };
            };
            const hostSocketId = crypto.randomUUID();
            const hostPlayer = resolvePlayerInput(body.identity, hostSocketId, body.payload);
            if (!hostPlayer) {
                return Response.json({ error: 'Choose a player name.' }, { status: 400 });
            }
            const now = Date.now();
            // Start with a 30s attach window so abandoned creations self-clean if WS never connects.
            const room = createTriviaRoom(body.code, hostPlayer, now, false);
            room.players[0].removeAt = now + 30_000;
            this.saveRoom(room);
            await this.syncAlarm();
            return Response.json({ gameCode: room.code, hostId: hostSocketId }, { status: 201 });
        }

        if (request.method === 'POST' && url.pathname === '/leave') {
            const body = (await request.json()) as { identity: VerifiedIdentity };
            const room = this.loadRoom();
            if (!room) return Response.json({ ok: true });
            const outcome = removePlayerByKey(room, body.identity.key);
            if (outcome.destroyed) {
                this.deleteRoom();
                for (const ws of this.ctx.getWebSockets()) {
                    try {
                        ws.close(1000, 'Room closed');
                    } catch {
                        // Ignore
                    }
                }
            } else if (outcome.removed) {
                this.saveRoom(room);
                this.broadcast({ type: 'update-players', players: publicPlayers(room) });
                if (outcome.shouldEvaluate) await this.evaluateAndBroadcast(room);
            }
            await this.syncAlarm();
            return Response.json({ ok: true });
        }

        if (url.pathname === '/ws') {
            if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
                return new Response('Expected WebSocket upgrade.', { status: 426 });
            }
            const rawIdentity = request.headers.get('x-trivia-identity');
            if (!rawIdentity) return new Response('Unauthorized', { status: 401 });
            const identity = JSON.parse(rawIdentity) as VerifiedIdentity;

            const pair = new WebSocketPair();
            const [client, server] = Object.values(pair);
            const socketId = crypto.randomUUID();
            const now = Date.now();
            const attachment: SocketAttachment = {
                socketId,
                key: identity.key,
                userId: identity.userId,
                name: identity.name,
                avatar: identity.avatar ?? null,
                rateWindowStart: now,
                rateCount: 0,
            };

            this.ctx.acceptWebSocket(server, [identity.key]);
            server.serializeAttachment(attachment);
            this.send(server, { type: 'connected', socketId });

            const room = this.loadRoom();
            if (room) {
                const restored = restorePlayer(room, identity, socketId, now);
                if (restored) {
                    if (restored.replacedSocketId) {
                        this.closeReplacedSockets(identity.key, socketId);
                    }
                    this.saveRoom(room);
                    await this.syncAlarm();
                    if (restored.changed) {
                        this.broadcast({ type: 'update-players', players: publicPlayers(room) });
                    }
                }
            }

            const protocol = request.headers.get('x-trivia-ws-protocol');
            const responseHeaders = protocol ? { 'Sec-WebSocket-Protocol': protocol } : undefined;
            return new Response(null, { status: 101, webSocket: client, headers: responseHeaders });
        }

        return new Response('Not found', { status: 404 });
    }

    async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
        if (typeof message !== 'string') return;
        if (message.length > MAX_WS_MESSAGE_BYTES) {
            this.send(ws, { type: 'error', message: 'Message too large.' });
            return;
        }
        const attachment = ws.deserializeAttachment() as SocketAttachment | null;
        if (!attachment) return;
        const now = Date.now();
        if (!checkRateLimit(attachment, now)) {
            ws.serializeAttachment(attachment);
            this.send(ws, { type: 'error', message: 'Too many requests.' });
            return;
        }
        ws.serializeAttachment(attachment);

        let parsed: Record<string, unknown>;
        try {
            const value = JSON.parse(message);
            if (!value || typeof value !== 'object' || Array.isArray(value)) return;
            parsed = value as Record<string, unknown>;
        } catch {
            return;
        }

        const type = parsed.type;
        const identity: VerifiedIdentity = {
            key: attachment.key,
            userId: attachment.userId,
            name: attachment.name,
            avatar: attachment.avatar ?? null,
        };

        if (type === 'join-game') {
            const requestId = typeof parsed.requestId === 'string' ? parsed.requestId : undefined;
            const room = this.loadRoom();
            if (!room) {
                this.send(ws, {
                    type: 'join-error',
                    message: 'Game not found. Please check the code.',
                    requestId,
                });
                return;
            }
            const restored = restorePlayer(room, identity, attachment.socketId, now);
            if (restored) {
                if (restored.replacedSocketId) {
                    this.closeReplacedSockets(identity.key, attachment.socketId);
                }
            } else {
                if (room.players.length >= MAX_PLAYERS || (room.phase !== 'lobby' && room.phase !== 'finished')) {
                    this.send(ws, {
                        type: 'join-error',
                        message: 'This lobby is full or the game has already started.',
                        requestId,
                    });
                    return;
                }
                const playerInput =
                    parsed.player && typeof parsed.player === 'object'
                        ? (parsed.player as { name?: unknown; avatar?: unknown })
                        : undefined;
                const player = resolvePlayerInput(identity, attachment.socketId, playerInput);
                if (!player) {
                    this.send(ws, { type: 'join-error', message: 'Choose a player name.', requestId });
                    return;
                }
                room.players.push(player);
                room.lastActivityAt = now;
            }
            this.saveRoom(room);
            await this.syncAlarm();
            this.broadcast({ type: 'update-players', players: publicPlayers(room) });
            this.send(ws, { type: 'join-success', gameCode: room.code, requestId });
            return;
        }

        if (type === 'get-players') {
            const room = this.loadRoom();
            if (!room) {
                this.send(ws, { type: 'join-error', message: 'Game not found.' });
                return;
            }
            const restored = restorePlayer(room, identity, attachment.socketId, now);
            if (!restored) return;
            if (restored.replacedSocketId) this.closeReplacedSockets(identity.key, attachment.socketId);
            this.saveRoom(room);
            await this.syncAlarm();
            this.broadcast({ type: 'update-players', players: publicPlayers(room) });
            return;
        }

        if (type === 'get-state') {
            const room = this.loadRoom();
            if (!room) {
                this.send(ws, { type: 'join-error', message: 'Game not found.' });
                return;
            }
            const restored = restorePlayer(room, identity, attachment.socketId, now);
            if (!restored) {
                this.send(ws, { type: 'join-error', message: 'Please join this room before continuing.' });
                return;
            }
            if (restored.replacedSocketId) this.closeReplacedSockets(identity.key, attachment.socketId);
            this.saveRoom(room);
            await this.syncAlarm();
            if (restored.changed) {
                this.broadcast({ type: 'update-players', players: publicPlayers(room) });
            }
            this.send(ws, { type: 'state', ...buildStateView(room, restored.player, now) });
            if (room.phase === 'reveal' && room.correctAnswer !== undefined && room.transitionEnd !== null) {
                this.send(ws, {
                    type: 'question-ended',
                    correctAnswer: room.correctAnswer,
                    players: publicPlayers(room),
                    transitionEnd: room.transitionEnd,
                });
            }
            if (room.phase === 'finished') {
                this.send(ws, { type: 'game-over', players: publicPlayers(room) });
            }
            return;
        }

        if (type === 'set-ready') {
            const room = this.loadRoom();
            if (!room || (room.phase !== 'lobby' && room.phase !== 'finished') || typeof parsed.ready !== 'boolean') {
                return;
            }
            const player = room.players.find((p) => p.id === attachment.socketId && p.key === attachment.key);
            if (!player || player.ready === parsed.ready) return;
            player.ready = parsed.ready;
            room.lastActivityAt = now;
            this.saveRoom(room);
            this.broadcast({ type: 'update-players', players: publicPlayers(room) });
            return;
        }

        if (type === 'start-game') {
            const settings =
                parsed.settings && typeof parsed.settings === 'object'
                    ? (parsed.settings as Partial<TriviaSettings>)
                    : undefined;
            await this.handleStart(ws, attachment, settings, false);
            return;
        }

        if (type === 'rematch-game') {
            await this.handleStart(ws, attachment, undefined, true);
            return;
        }

        if (type === 'submit-answer') {
            const room = this.loadRoom();
            if (!room || room.phase !== 'question' || parsed.questionIndex !== room.index) return;
            if (room.endAt && now >= room.endAt) {
                await this.evaluateAndBroadcast(room, now);
                return;
            }
            const player = room.players.find((p) => p.id === attachment.socketId && p.key === attachment.key);
            if (!player || player.lastAnswer || typeof parsed.answer !== 'string' || !room.answers.includes(parsed.answer)) {
                return;
            }
            player.lastAnswer = parsed.answer;
            room.lastActivityAt = now;
            this.saveRoom(room);
            this.broadcast({ type: 'update-players', players: publicPlayers(room) });
            if (room.players.every((p) => p.disconnected || Boolean(p.lastAnswer))) {
                this.broadcast({ type: 'all-answered', players: publicPlayers(room) });
                await this.evaluateAndBroadcast(room, now);
            }
            return;
        }

        if (type === 'leave-game') {
            const room = this.loadRoom();
            if (!room || !room.players.some((p) => p.id === attachment.socketId)) return;
            const outcome = removePlayerByKey(room, attachment.key, now);
            if (outcome.destroyed) {
                this.deleteRoom();
            } else if (outcome.removed) {
                this.saveRoom(room);
                this.broadcast({ type: 'update-players', players: publicPlayers(room) });
                if (outcome.shouldEvaluate) await this.evaluateAndBroadcast(room, now);
            }
            await this.syncAlarm();
        }
    }

    async webSocketClose(ws: WebSocket): Promise<void> {
        await this.handleDisconnect(ws);
    }

    async webSocketError(ws: WebSocket): Promise<void> {
        await this.handleDisconnect(ws);
    }

    private async handleDisconnect(ws: WebSocket): Promise<void> {
        const attachment = ws.deserializeAttachment() as SocketAttachment | null;
        if (!attachment) return;
        const room = this.loadRoom();
        if (!room) return;
        const marked = markPlayerDisconnected(room, attachment.socketId);
        if (!marked) return;
        this.saveRoom(room);
        await this.syncAlarm();
        this.broadcast({ type: 'update-players', players: publicPlayers(room) });
    }

    async alarm(): Promise<void> {
        const now = Date.now();
        let room = this.loadRoom();
        if (room) {
            let playersChanged = false;
            let shouldEvaluateAfterRemovals = false;
            const expiredKeys = room.players
                .filter((p) => p.removeAt !== null && p.removeAt <= now)
                .map((p) => p.key);

            for (const key of expiredKeys) {
                const outcome = removePlayerByKey(room, key, now);
                if (outcome.destroyed) {
                    this.deleteRoom();
                    room = null;
                    break;
                }
                if (outcome.removed) {
                    playersChanged = true;
                    if (outcome.shouldEvaluate) shouldEvaluateAfterRemovals = true;
                }
            }

            if (room && playersChanged) {
                this.saveRoom(room);
                this.broadcast({ type: 'update-players', players: publicPlayers(room) });
                if (shouldEvaluateAfterRemovals) {
                    await this.evaluateAndBroadcast(room, now);
                }
            }

            if (room && room.phase === 'loading' && room.loadingDeadline !== null && room.loadingDeadline <= now) {
                if (abortLoading(room, undefined, now)) {
                    this.saveRoom(room);
                    this.broadcast({ type: 'start-error', message: 'Question loading timed out. Please try again.' });
                }
            }

            if (room && room.phase === 'question' && room.endAt !== null && room.endAt <= now) {
                await this.evaluateAndBroadcast(room, now);
            }

            if (room && room.phase === 'reveal' && room.transitionEnd !== null && room.transitionEnd <= now) {
                await this.advanceQuestion(room, now);
            }

            if (room && room.lastActivityAt + IDLE_ROOM_TTL_MS <= now) {
                for (const ws of this.ctx.getWebSockets()) {
                    this.send(ws, { type: 'join-error', message: 'This room closed due to inactivity.' });
                    try {
                        ws.close(4003, 'Idle timeout');
                    } catch {
                        // ignore
                    }
                }
                this.deleteRoom();
            }
        }

        await this.flushPendingStats();
        await this.syncAlarm();
    }
}
