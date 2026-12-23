import { expect, test } from 'bun:test';
import {
    generateRoomCode,
    ROOM_CODE_PATTERN,
    signInternalRequest,
    signRealtimeTicket,
    verifyInternalRequest,
    verifyRealtimeTicket,
} from '../src/lib/realtime-protocol';

const secret = 'test-realtime-shared-secret-at-least-32-chars';

test('realtime tickets sign and verify user identity and reject tampering or expiry', async () => {
    const now = 1_700_000_000_000;
    const token = await signRealtimeTicket(
        { id: 'user_123', name: 'Alice', avatar: '/api/avatars/user_123?v=1' },
        secret,
        60_000,
        now,
    );

    const verified = await verifyRealtimeTicket(token, secret, now + 10_000);
    expect(verified).toEqual({
        sub: 'user_123',
        name: 'Alice',
        avatar: '/api/avatars/user_123?v=1',
        iat: now,
        exp: now + 60_000,
    });

    // Expired ticket rejected
    expect(await verifyRealtimeTicket(token, secret, now + 60_001)).toBeNull();
    // Wrong secret rejected
    expect(await verifyRealtimeTicket(token, 'wrong-secret', now + 10_000)).toBeNull();
    // Tampered payload rejected
    const [, sig] = token.split('.');
    const forgedPayload = btoa(
        JSON.stringify({ sub: 'admin', name: 'Admin', avatar: null, iat: now, exp: now + 60_000 }),
    ).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    expect(await verifyRealtimeTicket(`${forgedPayload}.${sig}`, secret, now + 10_000)).toBeNull();
});

test('internal signed requests detect body tampering, replay outside window, and wrong secrets', async () => {
    const now = 1_700_000_000_000;
    const body = JSON.stringify({ events: [{ kind: 'game', userId: 'u1', eventId: 'game:1', won: true }] });
    const headers = new Headers(await signInternalRequest(body, secret, now));

    expect(await verifyInternalRequest(body, headers, secret, now + 1_000)).toBe(true);
    expect(await verifyInternalRequest(`${body} `, headers, secret, now + 1_000)).toBe(false);
    expect(await verifyInternalRequest(body, headers, 'different-secret', now + 1_000)).toBe(false);
    expect(await verifyInternalRequest(body, headers, secret, now + 301_000)).toBe(false);
});

test('room code generator produces valid 5-character uppercase alphanumeric codes', () => {
    const codes = new Set<string>();
    for (let i = 0; i < 50; i++) {
        const code = generateRoomCode();
        expect(ROOM_CODE_PATTERN.test(code)).toBe(true);
        codes.add(code);
    }
    expect(codes.size).toBeGreaterThan(45);
});
