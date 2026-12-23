import { toNextJsHandler } from 'better-auth/next-js';
import { checkRateLimit, getClientIp, isGuest, jsonNoStore } from '@/server/http';
import { getAuth } from '@/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function withNoStore(response: Response): Response {
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

async function handle(request: Request, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT'): Promise<Response> {
    if (new URL(request.url).pathname === '/api/auth/get-session') {
        if (method === 'GET' && isGuest(request)) return jsonNoStore(null);
        const limited = checkRateLimit('session:' + (getClientIp(request) || 'anonymous'));
        if (limited) return limited;
    }
    const handlers = toNextJsHandler(getAuth());
    const response = await handlers[method](request);
    return withNoStore(response);
}

export const GET = (request: Request) => handle(request, 'GET');
export const POST = (request: Request) => handle(request, 'POST');
export const PATCH = (request: Request) => handle(request, 'PATCH');
export const DELETE = (request: Request) => handle(request, 'DELETE');
export const PUT = (request: Request) => handle(request, 'PUT');
