import { DurableObject } from 'cloudflare:workers';
import catalogue from '../../src/lib/guess-who/catalogue.json';
import {
    guessCategories,
    type GuessAction,
    type GuessCard,
    type GuessReply,
    type GuessRequest,
} from '../../src/lib/guess-who/types';
import type { GuessServerMessage, VerifiedIdentity } from '../../src/lib/realtime-protocol';
import {
    applyAction,
    createRoom,
    viewRoom,
    type GuessRoom as GuessRoomState,
    type RoomPlayer,
} from '../../src/server/guess-who/engine';
import {
    checkRateLimit,
    MAX_WS_MESSAGE_BYTES,
    type Env,
    type SocketAttachment,
} from './env';

const DISCONNECT_GRACE_MS = 30_000;
const IDLE_ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_RECEIPTS = 128;

const cards: GuessCard[] = catalogue.map((c) => ({
    id: c.id,
    name: c.name,
    image: c.image,
    category: c.category as GuessCard['category'],
}));

type PersistedGuessRoom = {
    room: GuessRoomState;
    disconnectDeadlines: Record<string, number>;
    lastActivityAt: number;
};

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid game request.');
    return value as Record<string, unknown>;
}

function text(value: unknown, limit: number): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) {
        throw new Error('Invalid game input.');
    }
    return value.trim();
}

function parseRequest(value: unknown): GuessRequest {
    const payload = record(value);
    const action = record(payload.action);
    const requestId = text(payload.requestId, 64);
    const code = payload.code === undefined ? undefined : text(payload.code, 5).toUpperCase();
    if (code && !/^[A-Z0-9]{5}$/.test(code)) throw new Error('Enter a five-character game code.');
    const version = payload.version;
    if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)) {
        throw new Error('Invalid game version.');
    }
    let parsed: GuessAction;
    switch (action.type) {
        case 'create':
            parsed = { type: 'create', name: text(action.name, 100).slice(0, 15), fresh: action.fresh === true };
            break;
        case 'join':
            parsed = { type: 'join', name: text(action.name, 100).slice(0, 15) };
            break;
        case 'ready':
            if (typeof action.ready !== 'boolean') throw new Error('Choose a valid ready status.');
            parsed = { type: 'ready', ready: action.ready };
            break;
        case 'settings': {
            const category = guessCategories.find((c) => c.id === action.category)?.id;
            if (!category || typeof action.chat !== 'boolean') {
                throw new Error('Choose a valid category and chat setting.');
            }
            parsed = { type: 'settings', category, chat: action.chat };
            break;
        }
        case 'select':
        case 'guess':
            parsed = { type: action.type, cardId: text(action.cardId, 100) };
            break;
        case 'ask':
            parsed = { type: 'ask', text: text(action.text, 240) };
            break;
        case 'answer':
            if (action.answer !== 'Yes' && action.answer !== 'No' && action.answer !== 'Not sure') {
                throw new Error('Choose Yes, No or Not sure.');
            }
            parsed = { type: 'answer', answer: action.answer };
            break;
        case 'state':
        case 'leave':
        case 'start':
        case 'rematch':
        case 'return-lobby':
        case 'end-turn':
            parsed = { type: action.type };
            break;
        default:
            throw new Error('Unknown game action.');
    }
    return { requestId, code, version: typeof version === 'number' ? version : undefined, action: parsed };
}

export class GuessRoom extends DurableObject<Env> {
    private persisted: PersistedGuessRoom | null | undefined = undefined;

    constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
        this.ctx.blockConcurrencyWhile(async () => {
            this.ctx.storage.sql.exec(`
                CREATE TABLE IF NOT EXISTS room_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS request_receipts (
                    request_id TEXT NOT NULL,
                    player_key TEXT NOT NULL,
                    reply_json TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (request_id, player_key)
                );
            `);
        });
    }

    private loadState(): PersistedGuessRoom | null {
        if (this.persisted !== undefined) return this.persisted;
        const rows = this.ctx.storage.sql.exec<{ data: string }>('SELECT data FROM room_state WHERE id = 1').toArray();
        this.persisted = rows.length ? (JSON.parse(rows[0].data) as PersistedGuessRoom) : null;
        return this.persisted;
    }

    private saveState(state: PersistedGuessRoom): void {
        this.persisted = state;
        this.ctx.storage.sql.exec(
            'INSERT OR REPLACE INTO room_state (id, data) VALUES (1, ?)',
            JSON.stringify(state),
        );
    }

    private deleteState(): void {
        this.persisted = null;
        this.ctx.storage.sql.exec('DELETE FROM room_state WHERE id = 1');
        this.ctx.storage.sql.exec('DELETE FROM request_receipts');
    }

    private getReceipt(requestId: string, playerKey: string): GuessReply | null {
        const rows = this.ctx.storage.sql
            .exec<{ reply_json: string }>(
                'SELECT reply_json FROM request_receipts WHERE request_id = ? AND player_key = ?',
                requestId,
                playerKey,
            )
            .toArray();
        return rows.length ? (JSON.parse(rows[0].reply_json) as GuessReply) : null;
    }

    private saveReceipt(requestId: string, playerKey: string, reply: GuessReply, now: number): void {
        this.ctx.storage.sql.exec(
            'INSERT OR REPLACE INTO request_receipts (request_id, player_key, reply_json, created_at) VALUES (?, ?, ?, ?)',
            requestId,
            playerKey,
            JSON.stringify(reply),
            now,
        );
        this.ctx.storage.sql.exec(
            `DELETE FROM request_receipts WHERE rowid NOT IN (
                SELECT rowid FROM request_receipts ORDER BY created_at DESC LIMIT ?
            )`,
            MAX_RECEIPTS,
        );
    }

    private async syncAlarm(): Promise<void> {
        const state = this.loadState();
        if (!state) {
            await this.ctx.storage.deleteAlarm();
            return;
        }
        const deadlines = [
            ...Object.values(state.disconnectDeadlines),
            state.lastActivityAt + IDLE_ROOM_TTL_MS,
        ];
        const earliest = Math.min(...deadlines);
        await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, earliest));
    }

    private send(ws: WebSocket, message: GuessServerMessage): void {
        try {
            ws.send(JSON.stringify(message));
        } catch {
            // Socket already closed.
        }
    }

    private publish(room: GuessRoomState): void {
        const sockets = this.ctx.getWebSockets();
        for (const player of room.players) {
            if (!player.connected) continue;
            const target = sockets.find((ws) => {
                const att = ws.deserializeAttachment() as SocketAttachment | null;
                return att?.socketId === player.socketId;
            });
            if (target) {
                this.send(target, { type: 'guess-state', state: viewRoom(room, player.id) });
            }
        }
    }

    private closeReplacedSockets(playerKey: string, currentSocketId: string): void {
        for (const ws of this.ctx.getWebSockets(playerKey)) {
            const att = ws.deserializeAttachment() as SocketAttachment | null;
            if (!att || att.socketId === currentSocketId) continue;
            this.send(ws, { type: 'guess-replaced', message: 'This player continued in another tab.' });
            try {
                ws.close(4002, 'Replaced');
            } catch {
                // Already closing.
            }
        }
    }

    private forget(state: PersistedGuessRoom, player: RoomPlayer, now = Date.now()): void {
        delete state.disconnectDeadlines[player.id];
        state.room.players = state.room.players.filter((p) => p !== player);
        state.lastActivityAt = now;
        if (!state.room.players.length) {
            this.deleteState();
            return;
        }
        if (state.room.hostId === player.id) {
            state.room.hostId = state.room.players[0].id;
        }
        if (state.room.phase !== 'lobby') {
            state.room.phase = 'abandoned';
            state.room.turnId = null;
            state.room.pendingQuestion = null;
        }
        state.room.version += 1;
        this.saveState(state);
        this.publish(state.room);
    }

    private restore(
        state: PersistedGuessRoom,
        identity: VerifiedIdentity,
        socketId: string,
        now = Date.now(),
    ): RoomPlayer | undefined {
        const player = state.room.players.find((p) => p.key === identity.key);
        if (!player) return undefined;
        delete state.disconnectDeadlines[player.id];
        const changed = !player.connected || player.socketId !== socketId;
        if (player.socketId !== socketId) {
            this.closeReplacedSockets(identity.key, socketId);
        }
        player.connected = true;
        player.socketId = socketId;
        if (identity.userId && identity.name) {
            player.name = identity.name.slice(0, 15);
        }
        state.lastActivityAt = now;
        if (changed) {
            state.room.version += 1;
            this.saveState(state);
            this.publish(state.room);
        } else {
            this.saveState(state);
        }
        return player;
    }

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);

        if (request.method === 'POST' && url.pathname === '/init') {
            if (this.loadState()) {
                return Response.json({ error: 'Room already exists.' }, { status: 409 });
            }
            const body = (await request.json()) as {
                code: string;
                identity: VerifiedIdentity;
                name?: unknown;
            };
            const rawName = body.identity.userId
                ? body.identity.name || ''
                : typeof body.name === 'string'
                ? body.name.trim()
                : '';
            if (!rawName || rawName.length > 100) {
                return Response.json({ error: 'Invalid game input.' }, { status: 400 });
            }
            const now = Date.now();
            const player: RoomPlayer = {
                id: crypto.randomUUID(),
                key: body.identity.key,
                socketId: crypto.randomUUID(),
                name: rawName.slice(0, 15),
                connected: true,
                ready: true,
                secretId: null,
                skipNext: false,
            };
            const room = createRoom(body.code, player);
            // Require initial WebSocket attachment within 30s so abandoned rooms self-clean.
            const state: PersistedGuessRoom = {
                room,
                disconnectDeadlines: { [player.id]: now + DISCONNECT_GRACE_MS },
                lastActivityAt: now,
            };
            this.saveState(state);
            await this.syncAlarm();
            return Response.json({ state: viewRoom(room, player.id) }, { status: 201 });
        }

        if (request.method === 'POST' && url.pathname === '/leave') {
            const body = (await request.json()) as { identity: VerifiedIdentity };
            const state = this.loadState();
            if (!state) return Response.json({ ok: true });
            const player = state.room.players.find((p) => p.key === body.identity.key);
            if (player) {
                this.forget(state, player);
                await this.syncAlarm();
            }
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

            const state = this.loadState();
            if (state) {
                const player = this.restore(state, identity, socketId, now);
                if (player) {
                    await this.syncAlarm();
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
            this.send(ws, { type: 'error', message: 'Too many requests. Please slow down.' });
            return;
        }
        ws.serializeAttachment(attachment);

        let envelope: Record<string, unknown>;
        try {
            const parsed = JSON.parse(message);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            envelope = parsed as Record<string, unknown>;
        } catch {
            return;
        }
        if (envelope.type !== 'guess-action') return;

        const rawRequest = envelope.request;
        const fallbackRequestId =
            rawRequest &&
            typeof rawRequest === 'object' &&
            !Array.isArray(rawRequest) &&
            typeof (rawRequest as Record<string, unknown>).requestId === 'string'
                ? ((rawRequest as Record<string, unknown>).requestId as string)
                : '';

        const identity: VerifiedIdentity = {
            key: attachment.key,
            userId: attachment.userId,
            name: attachment.name,
            avatar: attachment.avatar ?? null,
        };

        let state = this.loadState();
        let player: RoomPlayer | undefined;
        try {
            const request = parseRequest(rawRequest);
            const previous = this.getReceipt(request.requestId, attachment.key);
            if (previous) {
                this.send(ws, { type: 'guess-ack', requestId: request.requestId, reply: previous });
                return;
            }
            if (!state) {
                throw new Error('This room has ended or does not exist. Create a new game.');
            }
            if (request.action.type === 'join') {
                player = this.restore(state, identity, attachment.socketId, now);
                if (!player) {
                    if (state.room.players.length >= 2 || state.room.phase !== 'lobby') {
                        throw new Error('This room is full or the round has already started.');
                    }
                    player = {
                        id: crypto.randomUUID(),
                        key: attachment.key,
                        socketId: attachment.socketId,
                        name: (attachment.userId && attachment.name ? attachment.name : request.action.name).slice(0, 15),
                        connected: true,
                        ready: false,
                        secretId: null,
                        skipNext: false,
                    };
                    state.room.players.push(player);
                    state.room.version += 1;
                    state.lastActivityAt = now;
                    this.saveState(state);
                }
            } else {
                player =
                    request.action.type === 'state'
                        ? this.restore(state, identity, attachment.socketId, now)
                        : state.room.players.find(
                              (p) => p.key === attachment.key && p.socketId === attachment.socketId && p.connected,
                          );
                if (!player) throw new Error('Join this room before continuing.');
                if (request.action.type === 'leave') {
                    this.forget(state, player, now);
                    const reply: GuessReply = {};
                    if (this.loadState()) {
                        this.saveReceipt(request.requestId, attachment.key, reply, now);
                    }
                    await this.syncAlarm();
                    this.send(ws, { type: 'guess-ack', requestId: request.requestId, reply });
                    return;
                }
                if (request.action.type !== 'state') {
                    if (request.version !== state.room.version) {
                        throw new Error('The game changed. Please try your action again.');
                    }
                    applyAction(state.room, player.id, request.action, cards);
                    state.lastActivityAt = now;
                    this.saveState(state);
                }
            }
            const reply: GuessReply = { state: viewRoom(state.room, player.id) };
            this.saveReceipt(request.requestId, attachment.key, reply, now);
            await this.syncAlarm();
            this.publish(state.room);
            this.send(ws, { type: 'guess-ack', requestId: request.requestId, reply });
        } catch (error) {
            state = this.loadState();
            const reply: GuessReply = {
                error: error instanceof Error ? error.message : 'Could not complete that action.',
                ...(state && player && state.room.players.some((p) => p.id === player!.id)
                    ? { state: viewRoom(state.room, player.id) }
                    : {}),
            };
            if (fallbackRequestId) {
                this.send(ws, { type: 'guess-ack', requestId: fallbackRequestId, reply });
            } else {
                this.send(ws, { type: 'error', message: reply.error || 'Could not complete that action.' });
            }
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
        const state = this.loadState();
        if (!state) return;
        const player = state.room.players.find((p) => p.socketId === attachment.socketId && p.connected);
        if (!player) return;
        const now = Date.now();
        player.connected = false;
        state.room.version += 1;
        state.disconnectDeadlines[player.id] = now + DISCONNECT_GRACE_MS;
        state.lastActivityAt = now;
        this.saveState(state);
        await this.syncAlarm();
        this.publish(state.room);
    }

    async alarm(): Promise<void> {
        const now = Date.now();
        let state = this.loadState();
        if (!state) {
            await this.ctx.storage.deleteAlarm();
            return;
        }
        const expiredIds = Object.entries(state.disconnectDeadlines)
            .filter(([, deadline]) => deadline <= now)
            .map(([playerId]) => playerId);
        for (const playerId of expiredIds) {
            state = this.loadState();
            if (!state) break;
            const player = state.room.players.find((p) => p.id === playerId);
            if (player) this.forget(state, player, now);
            else delete state.disconnectDeadlines[playerId];
        }
        state = this.loadState();
        if (state && state.lastActivityAt + IDLE_ROOM_TTL_MS <= now) {
            for (const ws of this.ctx.getWebSockets()) {
                this.send(ws, { type: 'error', message: 'This room closed due to inactivity.' });
                try {
                    ws.close(4003, 'Idle timeout');
                } catch {
                    // ignore
                }
            }
            this.deleteState();
        }
        await this.syncAlarm();
    }
}
