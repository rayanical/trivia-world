'use client';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useAuth } from '@/context/AuthContext';
import type { GuessAction, GuessState } from '@/lib/guess-who/types';
import { useGuessConnection } from './GuessConnection';

const subscribe = () => () => {};
const rememberedRoom = () => {
    try {
        return sessionStorage.getItem('guessJoined') || '';
    } catch {
        return '';
    }
};
const serverRoom = () => null;

export function useGuessRoom(create: boolean, code?: string) {
    const connection = useGuessConnection();
    const { connected, connectToRoom, onState, send } = connection;
    const { profile, loading: authLoading } = useAuth();
    const [state, setState] = useState<GuessState | null>(null);
    const stateRef = useRef<GuessState | null>(null);
    const pendingRef = useRef(false);
    const createdRef = useRef(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const remembered = useSyncExternalStore(subscribe, rememberedRoom, serverRoom);
    const joined = create || Boolean(state) || (Boolean(code) && remembered === code);
    const checkingMembership = !create && remembered === null;

    const name = useCallback(() => {
        try {
            return profile?.username || sessionStorage.getItem('playerName') || 'Guest';
        } catch {
            return profile?.username || 'Guest';
        }
    }, [profile?.username]);

    const receive = useCallback(
        (next: GuessState) => {
            if ((code && next.code !== code) || (stateRef.current && next.version < stateRef.current.version)) return;
            stateRef.current = next;
            setState(next);
            try {
                sessionStorage.setItem('guessJoined', next.code);
            } catch {}
            if (create && !code) window.history.replaceState(window.history.state, '', `/guess-who/play?room=${next.code}`);
        },
        [code, create],
    );

    useEffect(() => onState(receive), [onState, receive]);

    // Connect directly to an existing room code when returning or opening an invite link.
    useEffect(() => {
        if (authLoading || !code) return;
        connectToRoom(code);
    }, [authLoading, code, connectToRoom]);

    // Create a brand new room when opening /guess-who/play without a ?room= code.
    useEffect(() => {
        if (authLoading || !create || code || createdRef.current) return;
        createdRef.current = true;
        let disposed = false;
        void send({ type: 'create', name: name(), fresh: true })
            .then((reply) => {
                if (disposed) return;
                if (reply.state) receive(reply.state);
                setError(reply.error || '');
            })
            .catch((reason) => {
                if (!disposed) {
                    createdRef.current = false;
                    setError(reason instanceof Error ? reason.message : 'Could not connect to this room.');
                }
            });
        return () => {
            disposed = true;
        };
    }, [authLoading, create, code, name, receive, send]);

    // Recover room state once connected to an existing room.
    useEffect(() => {
        const activeCode = stateRef.current?.code || code;
        if (!connected || !activeCode) return;
        let previouslyJoined = false;
        try {
            previouslyJoined = sessionStorage.getItem('guessJoined') === activeCode;
        } catch {}
        if (!create && !stateRef.current && !previouslyJoined) return;
        let disposed = false;
        void send({ type: 'state' }, activeCode)
            .then((reply) => {
                if (disposed) return;
                if (reply.state) receive(reply.state);
                setError(reply.error || '');
            })
            .catch((reason) => {
                if (!disposed) setError(reason instanceof Error ? reason.message : 'Could not connect to this room.');
            });
        return () => {
            disposed = true;
        };
    }, [connected, code, create, receive, send]);

    const act = async (action: GuessAction) => {
        if (pendingRef.current) return false;
        pendingRef.current = true;
        setPending(true);
        setError('');
        try {
            const reply = await connection.send(action, stateRef.current?.code || code, stateRef.current?.version);
            if (reply.state && (!stateRef.current || reply.state.version >= stateRef.current.version)) {
                stateRef.current = reply.state;
                setState(reply.state);
                try {
                    sessionStorage.setItem('guessJoined', reply.state.code);
                } catch {}
            }
            if (reply.error) {
                setError(reply.error);
                return false;
            }
            if (action.type === 'leave') {
                try {
                    sessionStorage.removeItem('guessJoined');
                } catch {}
                connection.disconnect();
            }
            return true;
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : 'Could not complete that action.');
            // Resolve an uncertain acknowledgement before permitting another turn command.
            if (stateRef.current && connection.connected) {
                try {
                    const reply = await connection.send({ type: 'state' }, stateRef.current.code);
                    if (reply.state && reply.state.version >= stateRef.current.version) {
                        stateRef.current = reply.state;
                        setState(reply.state);
                    }
                } catch {}
            }
            return false;
        } finally {
            pendingRef.current = false;
            setPending(false);
        }
    };

    return { state, joined, checkingMembership, pending, error, act, name, ...connection };
}
