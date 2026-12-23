import type { TriviaServerMessage } from './realtime-protocol';

type Listener = (...args: unknown[]) => void;

export function getRealtimeUrl(): string {
    return (
        process.env.NEXT_PUBLIC_REALTIME_URL ||
        process.env.NEXT_PUBLIC_SOCKET_URL ||
        'http://localhost:8787'
    ).replace(/\/$/, '');
}

export function toWebSocketUrl(baseUrl: string, path: string): string {
    const url = new URL(path, `${baseUrl}/`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString();
}

export function guestId(): string | undefined {
    if (typeof window === 'undefined') return undefined;
    const existing = sessionStorage.getItem('guestId');
    if (existing) return existing;
    const id = crypto.randomUUID();
    sessionStorage.setItem('guestId', id);
    return id;
}

export async function fetchRealtimeTicket(signal?: AbortSignal): Promise<string | null> {
    const timeout = AbortSignal.timeout(15_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch('/api/realtime/ticket', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: combined,
    });
    if (!response.ok) {
        let message = 'Could not authenticate your multiplayer session.';
        try {
            const data = (await response.json()) as { error?: string };
            if (data.error) message = data.error;
        } catch {
            // Keep default message.
        }
        throw new Error(message);
    }
    const data = (await response.json()) as { token: string | null };
    return data.token;
}

export async function createTriviaRoomHttp(
    player: { name: string; avatar: string | null },
    options: { authenticated: boolean; signal?: AbortSignal },
): Promise<string> {
    const ticket = options.authenticated ? await fetchRealtimeTicket(options.signal) : null;
    if (options.authenticated && !ticket) {
        throw new Error('Your session expired. Please sign in again.');
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (ticket) headers.Authorization = `Bearer ${ticket}`;
    else {
        const gid = guestId();
        if (gid) headers['X-Guest-Id'] = gid;
    }
    const timeout = AbortSignal.timeout(15_000);
    const combined = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetch(`${getRealtimeUrl()}/trivia/rooms`, {
        method: 'POST',
        headers,
        body: JSON.stringify(player),
        signal: combined,
    });
    let data: { gameCode?: string; error?: string };
    try {
        data = (await response.json()) as { gameCode?: string; error?: string };
    } catch {
        throw new Error('The game server returned an unexpected response. Please try again shortly.');
    }
    if (!response.ok || !data.gameCode) {
        throw new Error(data.error || 'Could not create a room. Please try again.');
    }
    return data.gameCode;
}

export function leaveTriviaRoomKeepalive(gameCode: string, ticket?: string | null): void {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (ticket) headers.Authorization = `Bearer ${ticket}`;
    else {
        const gid = guestId();
        if (gid) headers['X-Guest-Id'] = gid;
    }
    void fetch(`${getRealtimeUrl()}/trivia/rooms/${encodeURIComponent(gameCode)}/leave`, {
        method: 'POST',
        headers,
        body: '{}',
        keepalive: true,
    }).catch(() => {});
}

export class TriviaSocketClient {
    id: string | undefined = undefined;
    connected = false;
    auth: { authenticated?: boolean; guestId?: string } = {};
    private ws: WebSocket | null = null;
    private roomCode: string | null = null;
    private intentionalClose = false;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private pingTimer: ReturnType<typeof setInterval> | null = null;
    private reconnectAttempts = 0;
    private connectSeq = 0;
    private handlers = new Map<string, Set<Listener>>();

    on(event: string, listener: Listener): this {
        let set = this.handlers.get(event);
        if (!set) {
            set = new Set();
            this.handlers.set(event, set);
        }
        set.add(listener);
        return this;
    }

    once(event: string, listener: Listener): this {
        const wrapper: Listener = (...args) => {
            this.off(event, wrapper);
            listener(...args);
        };
        return this.on(event, wrapper);
    }

    off(event: string, listener: Listener): this {
        this.handlers.get(event)?.delete(listener);
        return this;
    }

    listeners(event: string): Listener[] {
        return [...(this.handlers.get(event) || [])];
    }

    removeAllListeners(event?: string): this {
        if (event) this.handlers.delete(event);
        else this.handlers.clear();
        return this;
    }

    private emitLocal(event: string, ...args: unknown[]): void {
        for (const listener of [...(this.handlers.get(event) || [])]) {
            listener(...args);
        }
    }

    private clearTimers(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
    }

    async connectToRoom(code: string, signal?: AbortSignal): Promise<boolean> {
        const normalized = code.trim().toUpperCase();
        if (!/^[A-Z0-9]{5}$/.test(normalized)) {
            this.emitLocal('join-error', 'Game not found. Please check the code.');
            return false;
        }
        if (this.roomCode === normalized && this.connected && this.ws?.readyState === WebSocket.OPEN) {
            return true;
        }
        if (this.roomCode !== normalized || !this.ws || this.ws.readyState >= WebSocket.CLOSING) {
            this.openRoom(normalized);
        }
        return this.waitForConnect(signal);
    }

    private waitForConnect(signal?: AbortSignal): Promise<boolean> {
        if (this.connected) return Promise.resolve(true);
        if (signal?.aborted) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
            const finish = (ok: boolean) => {
                clearTimeout(timer);
                this.off('connect', onConnect);
                this.off('connect_error', onError);
                signal?.removeEventListener('abort', onAbort);
                resolve(ok);
            };
            const onConnect = () => finish(true);
            const onError = () => finish(false);
            const onAbort = () => finish(false);
            const timer = setTimeout(() => finish(false), 15_000);
            this.once('connect', onConnect);
            this.once('connect_error', onError);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    private openRoom(code: string): void {
        this.clearTimers();
        this.intentionalClose = false;
        this.roomCode = code;
        const seq = ++this.connectSeq;
        if (this.ws) {
            const old = this.ws;
            this.ws = null;
            this.connected = false;
            try {
                old.close(1000, 'Switching room');
            } catch {
                // ignore
            }
        }

        void (async () => {
            let ticket: string | null = null;
            try {
                if (this.auth.authenticated) {
                    ticket = await fetchRealtimeTicket();
                    if (!ticket) {
                        if (seq !== this.connectSeq || this.intentionalClose) return;
                        this.intentionalClose = true;
                        this.emitLocal('connect_error', new Error('Your session expired. Please sign in again.'));
                        return;
                    }
                }
            } catch (error) {
                if (seq !== this.connectSeq || this.intentionalClose) return;
                this.emitLocal(
                    'connect_error',
                    error instanceof Error ? error : new Error('Unable to verify your session. Please reconnect.'),
                );
                this.scheduleReconnect(code, seq);
                return;
            }
            if (seq !== this.connectSeq || this.intentionalClose) return;

            const wsUrl = toWebSocketUrl(getRealtimeUrl(), `/trivia/rooms/${encodeURIComponent(code)}/ws`);
            const authProtocol = ticket
                ? `ticket.${ticket}`
                : `guest.${this.auth.guestId || guestId() || crypto.randomUUID()}`;
            const ws = new WebSocket(wsUrl, ['trivia-v1', authProtocol]);
            this.ws = ws;

            ws.addEventListener('open', () => {
                if (seq !== this.connectSeq || this.ws !== ws) return;
                this.reconnectAttempts = 0;
                this.pingTimer = setInterval(() => {
                    if (ws.readyState === WebSocket.OPEN) {
                        try {
                            ws.send('ping');
                        } catch {
                            // ignore
                        }
                    }
                }, 30_000);
            });

            ws.addEventListener('message', (event) => {
                if (seq !== this.connectSeq || this.ws !== ws) return;
                if (typeof event.data !== 'string' || event.data === 'pong') return;
                let msg: TriviaServerMessage;
                try {
                    msg = JSON.parse(event.data) as TriviaServerMessage;
                } catch {
                    return;
                }
                this.handleServerMessage(msg);
            });

            ws.addEventListener('error', () => {
                if (seq !== this.connectSeq || this.ws !== ws) return;
                if (!this.connected) {
                    this.emitLocal('connect_error', new Error('Could not connect to the game server.'));
                }
            });

            ws.addEventListener('close', (event) => {
                if (seq !== this.connectSeq || this.ws !== ws) return;
                this.clearTimers();
                const wasConnected = this.connected;
                this.connected = false;
                this.ws = null;
                if (wasConnected) this.emitLocal('disconnect');
                if (!this.intentionalClose && event.code !== 4002 && event.code !== 4003 && this.roomCode === code) {
                    this.scheduleReconnect(code, seq);
                }
            });
        })();
    }

    private scheduleReconnect(code: string, seq: number): void {
        if (this.intentionalClose || this.roomCode !== code || seq !== this.connectSeq) return;
        const delay = Math.min(5_000, 500 * Math.pow(2, this.reconnectAttempts++));
        this.reconnectTimer = setTimeout(() => {
            if (!this.intentionalClose && this.roomCode === code) {
                this.openRoom(code);
            }
        }, delay);
    }

    private handleServerMessage(msg: TriviaServerMessage): void {
        switch (msg.type) {
            case 'connected':
                this.id = msg.socketId;
                this.connected = true;
                this.emitLocal('connect');
                break;
            case 'update-players':
                this.emitLocal('update-players', msg.players);
                break;
            case 'join-success':
                this.emitLocal('join-success', { gameCode: msg.gameCode, requestId: msg.requestId });
                break;
            case 'join-error':
                this.emitLocal(
                    'join-error',
                    msg.requestId ? { message: msg.message, requestId: msg.requestId } : msg.message,
                );
                break;
            case 'state':
                this.emitLocal('state', msg);
                break;
            case 'game-preparing':
                this.emitLocal('game-preparing', { rematch: msg.rematch });
                break;
            case 'game-started':
                this.emitLocal('game-started', { settings: msg.settings });
                break;
            case 'question':
                this.emitLocal('question', msg);
                break;
            case 'all-answered':
                this.emitLocal('all-answered', { players: msg.players });
                break;
            case 'question-ended':
                this.emitLocal('question-ended', msg);
                break;
            case 'game-over':
                this.emitLocal('game-over', { players: msg.players });
                break;
            case 'start-error':
                this.emitLocal('start-error', msg.message);
                break;
            case 'stats-error':
                this.emitLocal('stats-error', msg.message);
                break;
            case 'error':
                this.emitLocal('connect_error', new Error(msg.message));
                break;
        }
    }

    emit(event: string, payload?: unknown): this {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return this;
        const body =
            typeof payload === 'string'
                ? { type: event, gameCode: payload }
                : payload && typeof payload === 'object'
                ? { type: event, ...(payload as Record<string, unknown>) }
                : { type: event };
        try {
            this.ws.send(JSON.stringify(body));
        } catch {
            // Close handler manages reconnect.
        }
        return this;
    }

    disconnect(): this {
        this.intentionalClose = true;
        this.roomCode = null;
        this.connectSeq += 1;
        this.clearTimers();
        const ws = this.ws;
        this.ws = null;
        const wasConnected = this.connected;
        this.connected = false;
        if (ws) {
            try {
                ws.close(1000, 'Client disconnected');
            } catch {
                // ignore
            }
        }
        if (wasConnected) this.emitLocal('disconnect');
        return this;
    }

    getCurrentRoom(): string | null {
        return this.roomCode;
    }
}

export const socket = new TriviaSocketClient();
