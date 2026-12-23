export function requiredEnv(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing required environment variable: ${name}`);
    return value;
}

function parseOrigins(raw: string): string[] {
    return raw
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => new URL(value).origin);
}

export function getFrontendOrigins(): string[] {
    const configured = process.env.FRONTEND_URL?.trim();
    if (configured) return parseOrigins(configured);
    const vercelProd = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
    if (vercelProd) return [new URL(`https://${vercelProd}`).origin];
    const vercelUrl = process.env.VERCEL_URL?.trim();
    if (vercelUrl) return [new URL(`https://${vercelUrl}`).origin];
    throw new Error('Missing required environment variable: FRONTEND_URL');
}

export function getFrontendUrl(): string {
    return getFrontendOrigins()[0];
}

export function getTrustedOrigins(): string[] {
    const origins = new Set(getFrontendOrigins());
    const extra = process.env.AUTH_TRUSTED_ORIGINS?.trim();
    if (extra) {
        for (const origin of parseOrigins(extra)) origins.add(origin);
    }
    const vercelUrl = process.env.VERCEL_URL?.trim();
    if (vercelUrl) origins.add(new URL(`https://${vercelUrl}`).origin);
    const vercelProd = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
    if (vercelProd) origins.add(new URL(`https://${vercelProd}`).origin);
    return [...origins];
}

export function getSiteUrl(): string {
    const publicUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
    if (publicUrl) return new URL(publicUrl).origin;
    const vercelProd = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
    if (vercelProd) return `https://${vercelProd}`;
    const vercelUrl = process.env.VERCEL_URL?.trim();
    if (vercelUrl) return `https://${vercelUrl}`;
    const frontend = process.env.FRONTEND_URL?.trim();
    if (frontend) return parseOrigins(frontend)[0];
    return 'http://localhost:3000';
}

export function getRealtimeSecret(): string {
    return requiredEnv('REALTIME_SHARED_SECRET');
}
