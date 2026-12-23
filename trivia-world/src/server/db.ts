import { Pool } from 'pg';
import { requiredEnv } from './config';

type GlobalWithPool = typeof globalThis & {
    __triviaWorldPool?: Pool;
    __triviaWorldPoolUrl?: string;
};

function createPool(databaseUrl: string): Pool {
    // Neon supplies TLS settings in its connection string. Never disable certificate verification.
    const connectionUrl = new URL(databaseUrl);
    if (connectionUrl.searchParams.get('sslmode') === 'require') {
        connectionUrl.searchParams.set('sslmode', 'verify-full');
    }
    const pool = new Pool({
        connectionString: connectionUrl.toString(),
        max: 5,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 20_000,
    });
    pool.on('error', (error) => console.error('Unexpected database connection error', error.message));
    return pool;
}

export function getDb(): Pool {
    const databaseUrl = requiredEnv('DATABASE_URL');
    const g = globalThis as GlobalWithPool;
    if (!g.__triviaWorldPool || g.__triviaWorldPoolUrl !== databaseUrl) {
        g.__triviaWorldPool = createPool(databaseUrl);
        g.__triviaWorldPoolUrl = databaseUrl;
    }
    return g.__triviaWorldPool;
}

export async function closeDb(): Promise<void> {
    const g = globalThis as GlobalWithPool;
    if (g.__triviaWorldPool) {
        const pool = g.__triviaWorldPool;
        g.__triviaWorldPool = undefined;
        g.__triviaWorldPoolUrl = undefined;
        await pool.end();
    }
}
