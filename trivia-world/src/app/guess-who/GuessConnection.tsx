'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { authClient } from '@/lib/auth-client';
import { fetchRealtimeTicket, getRealtimeUrl, guestId, toWebSocketUrl } from '@/lib/socket';
import type { GuessAction, GuessReply, GuessRequest, GuessState } from '@/lib/guess-who/types';
import type { GuessServerMessage } from '@/lib/realtime-protocol';

type StateListener = (state: GuessState) => void;
type Connection = {
    connected: boolean;
    connectionError: string;
    connectToRoom: (code: string) => void;
    disconnect: () => void;
    onState: (listener: StateListener) => () => void;
    send: (action: GuessAction, code?: string, version?: number) => Promise<GuessReply>;
};

const Context = createContext<Connection | null>(null);

export default function GuessConnection({ children }: { children: ReactNode }) {
    const { data: session, isPending, error } = authClient.useSession();
    const authenticated = Boolean(session?.user);
    const wsRef = useRef<WebSocket | null>(null);
    const connectedRef = useRef(false);
    const roomCodeRef = useRef<string | null>(null);
    const intentionalRef = useRef(false);
    const seqRef = useRef(0);
    const reconnectAttemptsRef = useRef(0);
    const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const stateListenersRef = useRef<Set<StateListener>>(new Set());
    const pendingAcksRef = useRef<
        Map<string, { resolve: (reply: GuessReply) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>
    >(new Map());
    const connectWaitersRef = useRef<Set<(ok: boolean) => void>>(new Set());

    const [connected, setConnected] = useState(false);
    const [connectionError, setConnectionError] = useState('');

    const clearTimers = useCallback(() => {
        if (reconnectTimerRef.current) {
            clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
        }
        if (pingTimerRef.current) {
            clearInterval(pingTimerRef.current);
            pingTimerRef.current = null;
        }
    }, []);

    const rejectAllPending = useCallback((message: string) => {
        for (const [, pending] of pendingAcksRef.current) {
            clearTimeout(pending.timer);
            pending.reject(new Error(message));
        }
        pendingAcksRef.current.clear();
    }, []);

    const flushWaiters = useCallback((ok: boolean) => {
        for (const resolve of connectWaitersRef.current) resolve(ok);
        connectWaitersRef.current.clear();
    }, []);

    const disconnect = useCallback(() => {
        intentionalRef.current = true;
        roomCodeRef.current = null;
        seqRef.current += 1;
        clearTimers();
        const ws = wsRef.current;
        wsRef.current = null;
        connectedRef.current = false;
        setConnected(false);
        flushWaiters(false);
        rejectAllPending('Connection closed.');
        if (ws) {
            try {
                ws.close(1000, 'Client disconnected');
            } catch {
                // ignore
            }
        }
    }, [clearTimers, flushWaiters, rejectAllPending]);

    const openRoom = useCallback(
        (code: string) => {
            clearTimers();
            intentionalRef.current = false;
            roomCodeRef.current = code;
            const seq = ++seqRef.current;
            if (wsRef.current) {
                const old = wsRef.current;
                wsRef.current = null;
                connectedRef.current = false;
                setConnected(false);
                try {
                    old.close(1000, 'Switching room');
                } catch {
                    // ignore
                }
            }

            void (async () => {
                let ticket: string | null = null;
                try {
                    if (authenticated) {
                        ticket = await fetchRealtimeTicket();
                        if (!ticket) {
                            if (seq !== seqRef.current || intentionalRef.current) return;
                            intentionalRef.current = true;
                            connectedRef.current = false;
                            setConnected(false);
                            setConnectionError('Your session expired. Please sign in again.');
                            flushWaiters(false);
                            return;
                        }
                    }
                } catch {
                    if (seq !== seqRef.current || intentionalRef.current) return;
                    connectedRef.current = false;
                    setConnected(false);
                    setConnectionError('The game server is unavailable. Reconnecting in the background.');
                    flushWaiters(false);
                    const delay = Math.min(5_000, 500 * Math.pow(2, reconnectAttemptsRef.current++));
                    reconnectTimerRef.current = setTimeout(() => {
                        if (!intentionalRef.current && roomCodeRef.current === code) openRoom(code);
                    }, delay);
                    return;
                }
                if (seq !== seqRef.current || intentionalRef.current) return;

                const wsUrl = toWebSocketUrl(getRealtimeUrl(), `/guess/rooms/${encodeURIComponent(code)}/ws`);
                const authProtocol = ticket
                    ? `ticket.${ticket}`
                    : `guest.${guestId() || crypto.randomUUID()}`;
                const ws = new WebSocket(wsUrl, ['trivia-v1', authProtocol]);
                wsRef.current = ws;

                ws.addEventListener('open', () => {
                    if (seq !== seqRef.current || wsRef.current !== ws) return;
                    reconnectAttemptsRef.current = 0;
                    pingTimerRef.current = setInterval(() => {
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
                    if (seq !== seqRef.current || wsRef.current !== ws) return;
                    if (typeof event.data !== 'string' || event.data === 'pong') return;
                    let msg: GuessServerMessage;
                    try {
                        msg = JSON.parse(event.data) as GuessServerMessage;
                    } catch {
                        return;
                    }
                    if (msg.type === 'connected') {
                        connectedRef.current = true;
                        setConnected(true);
                        setConnectionError('');
                        flushWaiters(true);
                    } else if (msg.type === 'guess-state') {
                        for (const listener of stateListenersRef.current) listener(msg.state);
                    } else if (msg.type === 'guess-ack') {
                        const pending = pendingAcksRef.current.get(msg.requestId);
                        if (pending) {
                            clearTimeout(pending.timer);
                            pendingAcksRef.current.delete(msg.requestId);
                            pending.resolve(msg.reply);
                        }
                    } else if (msg.type === 'guess-replaced') {
                        intentionalRef.current = true;
                        setConnectionError(msg.message);
                        ws.close(4002, 'Replaced');
                    } else if (msg.type === 'error') {
                        setConnectionError(msg.message);
                    }
                });

                ws.addEventListener('error', () => {
                    if (seq !== seqRef.current || wsRef.current !== ws) return;
                    connectedRef.current = false;
                    setConnected(false);
                    setConnectionError('The game server is unavailable. Reconnecting in the background.');
                    flushWaiters(false);
                });

                ws.addEventListener('close', (event) => {
                    if (seq !== seqRef.current || wsRef.current !== ws) return;
                    clearTimers();
                    wsRef.current = null;
                    connectedRef.current = false;
                    setConnected(false);
                    flushWaiters(false);
                    rejectAllPending('Connection lost.');
                    if (!intentionalRef.current && event.code !== 4002 && event.code !== 4003 && roomCodeRef.current === code) {
                        const delay = Math.min(5_000, 500 * Math.pow(2, reconnectAttemptsRef.current++));
                        reconnectTimerRef.current = setTimeout(() => {
                            if (!intentionalRef.current && roomCodeRef.current === code) openRoom(code);
                        }, delay);
                    }
                });
            })();
        },
        [authenticated, clearTimers, flushWaiters, rejectAllPending],
    );

    const connectToRoom = useCallback(
        (code: string) => {
            if (isPending || error) return;
            const normalized = code.trim().toUpperCase();
            if (!/^[A-Z0-9]{5}$/.test(normalized)) return;
            if (roomCodeRef.current === normalized && wsRef.current && wsRef.current.readyState <= WebSocket.OPEN) {
                return;
            }
            openRoom(normalized);
        },
        [isPending, error, openRoom],
    );

    // Reconnect active room if user auth state changes.
    useEffect(() => {
        if (isPending || error) return;
        const active = roomCodeRef.current;
        if (active) openRoom(active);
    }, [isPending, error, authenticated, openRoom]);

    useEffect(() => () => disconnect(), [disconnect]);

    const onState = useCallback((listener: StateListener) => {
        stateListenersRef.current.add(listener);
        return () => {
            stateListenersRef.current.delete(listener);
        };
    }, []);

    const waitUntilConnected = useCallback((code: string): Promise<boolean> => {
        if (roomCodeRef.current === code && wsRef.current?.readyState === WebSocket.OPEN && connectedRef.current) {
            return Promise.resolve(true);
        }
        connectToRoom(code);
        return new Promise<boolean>((resolve) => {
            const done = (ok: boolean) => {
                clearTimeout(timer);
                connectWaitersRef.current.delete(done);
                resolve(ok);
            };
            const timer = setTimeout(() => done(false), 10_000);
            connectWaitersRef.current.add(done);
        });
    }, [connectToRoom]);

    const send = useCallback(
        async (action: GuessAction, code?: string, version?: number): Promise<GuessReply> => {
            if (action.type === 'create') {
                if (isPending || error) {
                    throw new Error('Checking your session. Please try again in a moment.');
                }
                const ticket = authenticated ? await fetchRealtimeTicket() : null;
                if (authenticated && !ticket) {
                    throw new Error('Your session expired. Please sign in again.');
                }
                const headers: Record<string, string> = { 'Content-Type': 'application/json' };
                if (ticket) headers.Authorization = `Bearer ${ticket}`;
                else headers['X-Guest-Id'] = guestId() || crypto.randomUUID();
                let previousCode = '';
                try {
                    previousCode = sessionStorage.getItem('guessJoined') || '';
                } catch {}
                const response = await fetch(`${getRealtimeUrl()}/guess/rooms`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        name: action.name,
                        fresh: action.fresh === true,
                        previousCode,
                    }),
                    signal: AbortSignal.timeout(10_000),
                });
                const data = (await response.json()) as GuessReply;
                if (!response.ok || data.error) {
                    return { error: data.error || 'Could not create a game room.' };
                }
                if (data.state?.code) {
                    openRoom(data.state.code);
                }
                return data;
            }

            const targetCode = (code || roomCodeRef.current || '').trim().toUpperCase();
            if (!/^[A-Z0-9]{5}$/.test(targetCode)) {
                return { error: 'Enter a five-character game code.' };
            }
            const ready = await waitUntilConnected(targetCode);
            const ws = wsRef.current;
            if (!ready || !ws || ws.readyState !== WebSocket.OPEN) {
                throw new Error('The game server is reconnecting. Please try again in a moment.');
            }
            const requestId = crypto.randomUUID();
            const request: GuessRequest = { requestId, action, code: targetCode, version };
            return new Promise<GuessReply>((resolve, reject) => {
                const timer = setTimeout(() => {
                    pendingAcksRef.current.delete(requestId);
                    reject(
                        new Error(
                            'The server did not confirm that action. Reconnect and check the game before trying again.',
                        ),
                    );
                }, 10_000);
                pendingAcksRef.current.set(requestId, { resolve, reject, timer });
                try {
                    ws.send(JSON.stringify({ type: 'guess-action', request }));
                } catch {
                    clearTimeout(timer);
                    pendingAcksRef.current.delete(requestId);
                    reject(new Error('Could not send that action. Please reconnect and try again.'));
                }
            });
        },
        [authenticated, error, isPending, openRoom, waitUntilConnected],
    );

    const value = useMemo<Connection>(
        () => ({ connected, connectionError, connectToRoom, disconnect, onState, send }),
        [connected, connectionError, connectToRoom, disconnect, onState, send],
    );
    return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useGuessConnection() {
    const connection = useContext(Context);
    if (!connection) throw new Error('Guess Who needs its connection provider.');
    return connection;
}
