import { betterAuth } from 'better-auth';
import { createAuthMiddleware, APIError } from 'better-auth/api';
import { bearer } from 'better-auth/plugins';
import { Resend } from 'resend';
import { getDb } from './db';
import { getFrontendUrl, getTrustedOrigins, requiredEnv } from './config';

export function isGoogleEnabled(): boolean {
    return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

function createAuth() {
    const resend = new Resend(requiredEnv('RESEND_API_KEY'));
    const sender = requiredEnv('RESEND_FROM_EMAIL');
    const googleEnabled = isGoogleEnabled();

    async function sendAccountEmail(to: string, subject: string, url: string) {
        const { error } = await resend.emails.send({
            from: sender,
            to,
            subject,
            text: `${subject}\n\n${url}\n\nIf you did not request this, you can ignore this email.`,
        });
        if (error) throw new Error(`Email delivery failed: ${error.message}`);
    }

    return betterAuth({
        database: getDb(),
        secret: requiredEnv('BETTER_AUTH_SECRET'),
        baseURL: process.env.BETTER_AUTH_URL?.trim() || getFrontendUrl(),
        trustedOrigins: getTrustedOrigins(),
        advanced: {
            ipAddress: {
                ipAddressHeaders: ['x-vercel-forwarded-for', 'x-forwarded-for', 'x-real-ip'],
            },
        },
        session: { cookieCache: { enabled: true, maxAge: 60 } },
        plugins: [bearer()],
        emailAndPassword: {
            enabled: true,
            minPasswordLength: 8,
            requireEmailVerification: false,
            revokeSessionsOnPasswordReset: true,
            sendResetPassword: async ({ user, url }) =>
                sendAccountEmail(user.email, 'Reset your Trivia World password', url),
        },
        emailVerification: {
            sendOnSignUp: false,
            sendOnSignIn: false,
            autoSignInAfterVerification: true,
            sendVerificationEmail: async ({ user, url }) =>
                sendAccountEmail(user.email, 'Verify your Trivia World email', url),
        },
        socialProviders: googleEnabled
            ? {
                  google: {
                      clientId: process.env.GOOGLE_CLIENT_ID!,
                      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
                  },
              }
            : {},
        hooks: {
            before: createAuthMiddleware(async (ctx) => {
                if (ctx.path === '/sign-up/email' || ctx.path === '/update-user') {
                    if (ctx.body?.name !== undefined) {
                        const name = typeof ctx.body.name === 'string' ? ctx.body.name.trim() : '';
                        if (name.length < 3 || name.length > 15) {
                            throw new APIError('BAD_REQUEST', { message: 'Username must be 3–15 characters.' });
                        }
                        ctx.body.name = name;
                    }
                    // Avatar URLs are set only after a validated server-side upload.
                    if (ctx.body?.image !== undefined) {
                        throw new APIError('BAD_REQUEST', { message: 'Use the avatar upload to change your picture.' });
                    }
                }
            }),
        },
        rateLimit: { enabled: true, storage: 'database', customRules: { '/get-session': false } },
    });
}

type AuthInstance = ReturnType<typeof createAuth>;
type GlobalWithAuth = typeof globalThis & {
    __triviaWorldAuth?: AuthInstance;
    __triviaWorldAuthKey?: string;
};

export function getAuth(): AuthInstance {
    const g = globalThis as GlobalWithAuth;
    const key = [
        process.env.DATABASE_URL,
        process.env.BETTER_AUTH_URL,
        process.env.FRONTEND_URL,
        process.env.BETTER_AUTH_SECRET,
        process.env.GOOGLE_CLIENT_ID,
    ].join('|');
    if (!g.__triviaWorldAuth || g.__triviaWorldAuthKey !== key) {
        g.__triviaWorldAuth = createAuth();
        g.__triviaWorldAuthKey = key;
    }
    return g.__triviaWorldAuth;
}
