'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { authClient } from '@/lib/auth-client';
import { useAlert } from './AlertContext';
import { getAnswerOutbox } from '@/lib/answer-outbox';
import { socket, guestId } from '@/lib/socket';

export type Profile = { username: string | null; avatar_url: string | null };
export type User = { id: string; email: string; name: string; image?: string | null };
type AuthContextValue = {
    user: User | null;
    profile: Profile | null;
    loading: boolean;
    refreshProfile: () => Promise<void>;
    requireServer: (multiplayer?: boolean) => boolean;
    connectRoom: (gameCode: string, signal?: AbortSignal) => Promise<boolean>;
    multiplayerConnected: boolean;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
    const { data: session, isPending, error, refetch } = authClient.useSession();
    const { showAlert } = useAlert();
    const [connected, setConnected] = useState(false);

    const profile = useMemo<Profile | null>(
        () => (session ? { username: session.user.name, avatar_url: session.user.image || null } : null),
        [session],
    );
    const owner = session?.user.id || 'guest';

    useEffect(() => {
        const outbox = getAnswerOutbox();
        outbox.setOwner(isPending || error ? null : owner);
        const resume = () => {
            void outbox.flush();
        };
        window.addEventListener('online', resume);
        return () => {
            window.removeEventListener('online', resume);
            outbox.setOwner(null);
        };
    }, [owner, isPending, error]);

    const refreshProfile = useCallback(async () => {
        await refetch({ query: { disableCookieCache: true } });
    }, [refetch]);

    useEffect(() => {
        if (!error) return;
        const timer = setTimeout(() => {
            void refetch();
        }, 5_000);
        return () => clearTimeout(timer);
    }, [error, refetch]);

    useEffect(() => {
        const onConnect = () => setConnected(true);
        const onDisconnect = () => setConnected(false);
        socket.on('connect', onConnect);
        socket.on('disconnect', onDisconnect);
        setConnected(socket.connected);
        return () => {
            socket.off('connect', onConnect);
            socket.off('disconnect', onDisconnect);
        };
    }, []);

    // Keep socket auth flags synchronized with Better Auth session changes.
    useEffect(() => {
        if (isPending || error) return;
        const authenticated = Boolean(session?.user);
        const previousAuthenticated = socket.auth.authenticated;
        socket.auth = { authenticated, guestId: guestId() };
        const activeRoom = socket.getCurrentRoom();
        if (activeRoom && previousAuthenticated !== undefined && previousAuthenticated !== authenticated) {
            socket.disconnect();
            void socket.connectToRoom(activeRoom);
        }
    }, [isPending, error, session?.user]);

    const requireServer = useCallback(
        (multiplayer = false) => {
            if (!isPending && !error && (!multiplayer || (connected && socket.connected))) return true;
            showAlert(
                error
                    ? 'The server is temporarily unavailable. Reconnecting in the background. Please try again shortly.'
                    : isPending
                    ? 'Checking your session. Please try again in a moment.'
                    : 'Connecting to the game room. Please try again in a moment.',
                'warning',
            );
            return false;
        },
        [isPending, error, connected, showAlert],
    );

    const connectRoom = useCallback(
        async (gameCode: string, signal?: AbortSignal) => {
            if (signal?.aborted) return false;
            if (isPending || error) {
                showAlert('Checking your session. Please try again in a moment.', 'warning');
                return false;
            }
            socket.auth = { authenticated: Boolean(session?.user), guestId: guestId() };
            const ready = await socket.connectToRoom(gameCode, signal);
            if (!ready && !signal?.aborted) {
                showAlert('Could not connect to the game room. Please try again shortly.', 'warning');
            }
            return ready;
        },
        [isPending, error, session?.user, showAlert],
    );

    const value = useMemo<AuthContextValue>(
        () => ({
            user: session?.user || null,
            profile,
            loading: isPending,
            refreshProfile,
            requireServer,
            connectRoom,
            multiplayerConnected: connected,
        }),
        [session, profile, isPending, refreshProfile, requireServer, connectRoom, connected],
    );

    return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
    const context = useContext(AuthContext);
    if (!context) throw new Error('useAuth must be used within an AuthProvider');
    return context;
}
