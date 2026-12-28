import { App, type Context, cors, csp, csrf, staticFiles } from 'fresh';
import { headers } from './middleware.ts';
import { ArcRateLimiter } from './lib/rate-limiting/src/arc-rate-limiter.ts';
import { ORIGIN, State } from './lib/types/common.ts';
import { NoteDatabase } from './lib/database/note-database.ts';
import { defaultLogger } from './lib/logging.ts';
import { apiErrorHandler } from './lib/http.ts';

const serverSecret = Deno.env.get('ARC_SECRET');
const databasePath = Deno.env.get('DATABASE_PATH');
let noteDatabase: NoteDatabase;

if (!serverSecret) {
    throw new Error('ARC_SECRET environment variable is not set');
}

try {
    noteDatabase = await new NoteDatabase(databasePath).init();
    defaultLogger.log(`Database Path Source: ${databasePath ? 'env' : 'default'}`);
} catch (error) {
    defaultLogger.error('Failed to initialize NoteDatabase', error);
    throw error;
}

// Configure rate limiter: 15 requests per minute, 5 min block duration
const rateLimiter = new ArcRateLimiter({
    maxRequests: 15,
    windowMs: 60 * 1000,
    blockDurationMs: 5 * 60 * 1000,
    identifier: 'vailnote-rate-limiter',
    serverSecret,
});

const rateLimitMiddleware = rateLimiter.middleware<State>();

// The build writes /.well-known/vailnote-build.json into _fresh/client after
// Fresh has generated its static file table, so staticFiles() cannot serve it.
// Read it from disk instead (built: ../client relative to _fresh/server; dev:
// ../_fresh/client relative to the repo root).
const BUILD_MANIFEST_PATH = '/.well-known/vailnote-build.json';
const BUILD_MANIFEST_URLS = [
    new URL('../client/.well-known/vailnote-build.json', import.meta.url),
    new URL('../_fresh/client/.well-known/vailnote-build.json', import.meta.url),
];

async function serveBuildManifest(): Promise<Response | null> {
    for (const url of BUILD_MANIFEST_URLS) {
        try {
            const body = await Deno.readFile(url);
            return new Response(body, {
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store',
                },
            });
        } catch {
            // Try the next location.
        }
    }
    return null;
}

export { noteDatabase };

export const app = new App<State>()
    .use(staticFiles())
    .use(cors({
        origin: ORIGIN,
        allowHeaders: ['Content-Type', 'Authorization'],
        allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        maxAge: 86400,
    }))
    .use(csrf({
        origin: ORIGIN,
    }))
    // The islands send notes with fetch(). Without JavaScript, or before it has
    // loaded, the browser would submit the form itself and send the note in
    // plaintext. scripts/verify-site.ts requires this directive.
    .use(csp({ csp: ["form-action 'none'"] }))
    .use(async (ctx: Context<State>) => {
        // Skip rate limiting for read-only requests (GET/HEAD/OPTIONS). Only
        // mutating requests (e.g. POST /api/notes) are rate limited, so
        // visitors can always view the site without being blocked.
        const method = ctx.req.method;
        if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
            return await ctx.next();
        }
        const { pathname } = new URL(ctx.req.url);
        try {
            return await rateLimitMiddleware(ctx);
        } catch (error) {
            // The rate limiter runs at the app root, outside the `/api/*` error
            // route, so intercept its errors here: API clients must receive
            // JSON (with retry info), never the HTML error page.
            if (pathname.startsWith('/api/')) {
                ctx.error = error;
                return apiErrorHandler(ctx);
            }
            throw error;
        }
    })
    .use(headers({
        'Cross-Origin-Resource-Policy': 'same-site',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Permissions-Policy':
            'geolocation=(), camera=(), microphone=(), payment=(), usb=(), bluetooth=(), magnetometer=(), gyroscope=(), accelerometer=()',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
    }))
    .use(async (ctx: Context<State>) => {
        if (ctx.req.method === 'GET' && ctx.url.pathname === BUILD_MANIFEST_PATH) {
            const response = await serveBuildManifest();
            if (response) return response;
        }
        return await ctx.next();
    })
    // API errors (including 429 rate-limit responses) must be JSON, never
    // rendered as the HTML error page. Clients parse `message` from the body.
    // Note: Fresh matches error routes by URL segment, so `/api` (the shared
    // ancestor of all API routes) catches, while `/api/*` would not.
    .onError('/api', apiErrorHandler)
    .fsRoutes();
