export interface Env {
    TRIVIA_ROOM: DurableObjectNamespace;
    GUESS_ROOM: DurableObjectNamespace;
    TRUSTED_ORIGINS: string;
    APP_API_URL: string;
    REALTIME_SHARED_SECRET: string;
}

export type SocketAttachment = {
    socketId: string;
    key: string;
    userId?: string;
    name?: string;
    avatar?: string | null;
    rateWindowStart: number;
    rateCount: number;
};

export const MAX_WS_MESSAGE_BYTES = 16_384;
export const MAX_WS_EVENTS_PER_MINUTE = 180;

export function parseTrustedOrigins(raw: string | undefined): string[] {
    if (!raw) return [];
    return raw
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => {
            try {
                return new URL(value).origin;
            } catch {
                return value;
            }
        });
}

export function checkRateLimit(attachment: SocketAttachment, now = Date.now()): boolean {
    if (now - attachment.rateWindowStart > 60_000) {
        attachment.rateWindowStart = now;
        attachment.rateCount = 0;
    }
    attachment.rateCount += 1;
    return attachment.rateCount <= MAX_WS_EVENTS_PER_MINUTE;
}
