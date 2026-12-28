/**
 * Checks that a live VailNote origin serves exactly the files listed in a build
 * manifest, and that its pages run no code the manifest does not cover.
 *
 *   deno run --allow-net=vailnote.com --allow-read=vailnote-build.json \
 *     scripts/verify-site.ts --manifest vailnote-build.json --create-note
 *
 * Pass --manifest with a file you checked with `gh attestation verify`. Without
 * it the manifest comes from the site being checked, which only shows that the
 * site agrees with itself.
 *
 * Exit code 0 means every file matches and every page passed.
 */

// Inline specifier: visitors run this file straight from a URL, without the
// repository's import map.
// deno-lint-ignore no-import-prefix
import { type DefaultTreeAdapterTypes, parse } from 'npm:parse5@8.1.1';

const DEFAULT_ORIGIN = 'https://vailnote.com';
const MANIFEST_PATH = '/.well-known/vailnote-build.json';
const REQUEST_TIMEOUT_MS = 20_000;

/** Pages checked on every run. The last one does not exist, so it covers the error page. */
const DEFAULT_PAGES = ['/', '/verify', '/privacy', '/terms', '/verify-site-missing-note'];

export interface BuildManifest {
    schema: number;
    buildId: string;
    files: Record<string, string>;
}

export interface PageReport {
    /** Reasons the page must not be trusted. Empty means it passed. */
    problems: string[];
    /** Same-origin scripts and stylesheets the page loads, exactly as referenced. */
    assets: string[];
}

/**
 * The only inline script a VailNote page may contain: Fresh's loader, which
 * imports the client entry and islands, then calls boot() with a JSON string.
 */
const BOOT_SCRIPT = new RegExp(
    '^import \\{ boot \\} from "/assets/[\\w.-]+\\.js";' +
        '(?:import (?:[\\w$]+|\\{ [\\w$]+(?: as [\\w$]+)? \\}) from "/assets/[\\w.-]+\\.js";)*' +
        'boot\\(\\{[\\w$,]*\\},"(?:[^"\\\\]|\\\\.)*"\\);$',
);
const BOOT_IMPORT = /from "(\/assets\/[\w.-]+\.js)";/g;

/** Elements that can load or run other documents, or change how URLs resolve. */
const FORBIDDEN_ELEMENTS = new Set(['iframe', 'frame', 'object', 'embed', 'applet', 'base', 'portal', 'fencedframe']);

/** Link types that make the browser load code or styles. */
const LOADING_RELS = new Set(['stylesheet', 'modulepreload', 'preload', 'prefetch']);

function shorten(text: string): string {
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return oneLine.length > 100 ? `${oneLine.slice(0, 100)}...` : oneLine;
}

/** Checks one page's HTML and headers against an allowlist of what VailNote pages contain. */
export function checkPage(html: string, headers: Headers, manifest: BuildManifest, pageUrl: string): PageReport {
    const problems: string[] = [];
    const assets = new Set<string>();
    const origin = new URL(pageUrl).origin;

    function requireAsset(ref: string, source: string): void {
        let url: URL;
        try {
            url = new URL(ref, pageUrl);
        } catch {
            problems.push(`${source} has an invalid URL: ${shorten(ref)}`);
            return;
        }
        if (url.origin !== origin) {
            problems.push(`${source} loads from another origin: ${shorten(ref)}`);
        } else if (!Object.hasOwn(manifest.files, url.pathname)) {
            problems.push(`${source} loads a file the manifest does not cover: ${shorten(ref)}`);
        } else if (url.search && url.search !== `?__frsh_c=${manifest.buildId}`) {
            problems.push(`${source} has an unexpected query string: ${shorten(ref)}`);
        } else {
            assets.add(`${url.pathname}${url.search}`);
        }
    }

    // The browser must parse the page the same way this script does.
    const contentType = (headers.get('content-type') ?? '').toLowerCase().replace(/\s+/g, '');
    if (contentType !== 'text/html;charset=utf-8') problems.push(`unexpected content type: ${contentType || '(none)'}`);
    if (headers.has('refresh')) problems.push('the response has a Refresh header');
    for (const part of (headers.get('link') ?? '').split(/,(?=\s*<)/)) {
        if (!part.trim()) continue;
        const ref = part.match(/^\s*<([^>]*)>/)?.[1];
        if (ref === undefined) problems.push(`unreadable Link header: ${shorten(part)}`);
        else requireAsset(ref, 'Link header');
    }

    function checkElement(element: DefaultTreeAdapterTypes.Element): void {
        const name = element.tagName.toLowerCase();
        const attrs = new Map(element.attrs.map((attr) => [attr.name.toLowerCase(), attr.value]));

        if (FORBIDDEN_ELEMENTS.has(name)) problems.push(`unexpected <${name}> element`);

        for (const [attr, value] of attrs) {
            if (attr.startsWith('on')) problems.push(`<${name}> has an inline event handler: ${attr}`);
            // Fresh partials import script URLs named in a server response.
            if (attr === 'f-client-nav' || attr === 'f-partial') problems.push(`<${name}> enables Fresh partials`);
            // Browsers ignore whitespace and control characters in the scheme.
            // deno-lint-ignore no-control-regex
            if (/^javascript:/i.test(value.replace(/[\u0000-\u0020]+/g, ''))) {
                problems.push(`<${name}> has a javascript: URL in ${attr}`);
            }
        }

        if (name === 'meta' && attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh') {
            problems.push('unexpected <meta http-equiv="refresh">');
        }

        if (name === 'link') {
            const rels = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
            if (rels.some((rel) => LOADING_RELS.has(rel))) requireAsset(attrs.get('href') ?? '', '<link>');
        }

        if (name === 'script') {
            const src = attrs.get('src') ?? attrs.get('href') ?? attrs.get('xlink:href');
            if (src !== undefined) {
                requireAsset(src, '<script>');
                return;
            }
            const code = element.childNodes.map((node) => 'value' in node ? node.value : '').join('');
            if (attrs.get('type') !== 'module' || !BOOT_SCRIPT.test(code)) {
                problems.push(`unexpected inline <script>: ${shorten(code) || '(empty)'}`);
                return;
            }
            for (const match of code.matchAll(BOOT_IMPORT)) requireAsset(match[1], 'inline <script>');
        }
    }

    function walk(node: DefaultTreeAdapterTypes.Node): void {
        if ('tagName' in node) checkElement(node);
        if ('content' in node) walk(node.content);
        if ('childNodes' in node) { for (const child of node.childNodes) walk(child); }
    }
    walk(parse(html));

    return { problems, assets: [...assets] };
}

export async function sha256Sri(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return `sha256-${btoa(String.fromCharCode(...digest))}`;
}

function usage(): void {
    console.log(`Usage: verify-site.ts [origin] [options]

Checks a live VailNote origin (default ${DEFAULT_ORIGIN}) against a build manifest.

Options:
  --manifest <file>  Manifest to check against. Without it, the site's own
                     manifest is used, which proves much less.
  --page <path|url>  Also check this page, e.g. a note link. Repeatable. The part
                     after # (the decryption key) is never sent.
  --create-note      Also check the page that decrypts notes, by creating a note
                     of random bytes that expires after 10 minutes.
  -h, --help         Show this help`);
}

interface Options {
    origin: string;
    manifestPath?: string;
    pages: string[];
    createNote: boolean;
}

function usageError(message: string): never {
    console.error(message);
    Deno.exit(2);
}

function parseArgs(args: string[]): Options {
    const options: Options = { origin: DEFAULT_ORIGIN, pages: [], createNote: false };

    for (let i = 0; i < args.length; i++) {
        const [flag, inlineValue] = args[i].startsWith('--') ? args[i].split(/=(.*)/s) : [args[i]];
        const value = () => (inlineValue ?? args[++i]) || usageError(`${flag} needs a value`);

        if (flag === '-h' || flag === '--help') {
            usage();
            Deno.exit(0);
        } else if (flag === '--manifest') {
            options.manifestPath = value();
        } else if (flag === '--page') {
            options.pages.push(value());
        } else if (flag === '--create-note') {
            options.createNote = true;
        } else if (flag.startsWith('-')) {
            usageError(`Unknown option: ${flag}`);
        } else {
            options.origin = URL.canParse(flag) ? new URL(flag).origin : usageError(`Not a URL: ${flag}`);
        }
    }

    return options;
}

function request(url: string, init?: RequestInit): Promise<Response> {
    return fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

function parseManifest(raw: string, source: string): BuildManifest {
    let manifest: BuildManifest | null = null;
    try {
        manifest = JSON.parse(raw);
    } catch {
        // Reported below.
    }
    if (manifest?.schema !== 1 || typeof manifest.files !== 'object' || manifest.files === null) {
        throw new Error(`${source} is not a build manifest this script understands`);
    }
    if (Object.keys(manifest.files).length === 0) throw new Error(`${source} lists no files`);
    return manifest;
}

/** Creates a short-lived note of random bytes, so the page that decrypts notes can be checked. */
async function createNote(origin: string): Promise<string> {
    const random = (length: number) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(length))));
    const res = await request(`${origin}/api/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: random(48), iv: random(12), expiresIn: '10 minutes', manualDeletion: false }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || typeof body?.noteId !== 'string') throw new Error(`could not create a note (HTTP ${res.status})`);
    return `/${encodeURIComponent(body.noteId)}`;
}

async function main(): Promise<void> {
    const { origin, manifestPath, pages, createNote: withNote } = parseArgs(Deno.args);
    const manifestUrl = `${origin}${MANIFEST_PATH}`;
    const failures: string[] = [];

    let raw: string;
    if (manifestPath) {
        raw = await Deno.readTextFile(manifestPath);
    } else {
        const res = await request(manifestUrl);
        if (!res.ok) throw new Error(`GET ${manifestUrl} returned ${res.status}`);
        raw = await res.text();
    }
    const manifest = parseManifest(raw, manifestPath ?? manifestUrl);
    const entries = Object.entries(manifest.files);

    console.log(`origin:   ${origin}`);
    console.log(`manifest: ${manifestPath ?? manifestUrl} (build ${manifest.buildId || 'unknown'})`);

    /** Compares the bytes served at `ref` (path plus optional query) with the manifest. */
    async function checkFile(ref: string): Promise<void> {
        const url = new URL(ref, origin);
        const expected = manifest.files[url.pathname];
        if (url.origin !== origin || expected === undefined) {
            failures.push(`${ref}: not a file path on ${origin}`);
            return;
        }
        const res = await request(url.href);
        const actual = await sha256Sri(new Uint8Array(await res.arrayBuffer()));
        if (!res.ok) failures.push(`${ref}: HTTP ${res.status}`);
        else if (actual !== expected) failures.push(`${ref}: served ${actual}, manifest says ${expected}`);
    }

    await Promise.all(entries.map(([path]) => checkFile(path)));
    console.log(`files:    ${entries.length - failures.length} of ${entries.length} match`);

    const targets = [...DEFAULT_PAGES, ...pages];
    if (withNote) targets.push(await createNote(origin));

    const queried = new Set<string>();
    let pagesPassed = 0;
    for (const target of targets) {
        const url = new URL(target, origin);
        url.hash = '';
        if (url.origin !== origin) {
            failures.push(`page ${url.href}: not on ${origin}`);
            continue;
        }
        const res = await request(url.href, { redirect: 'manual', headers: { Accept: 'text/html' } });
        const html = await res.text();
        const { problems, assets } = checkPage(html, res.headers, manifest, url.href);
        if (res.status >= 300 && res.status < 400) problems.push(`redirects to ${res.headers.get('location')}`);
        if (!res.ok && target !== DEFAULT_PAGES.at(-1)) problems.push(`HTTP ${res.status}`);

        if (problems.length === 0) pagesPassed++;
        failures.push(...problems.map((problem) => `page ${url.pathname}: ${problem}`));
        for (const asset of assets) if (asset.includes('?')) queried.add(asset);
    }
    // A server can answer /x and /x?y differently, so hash those as referenced.
    await Promise.all([...queried].map(checkFile));
    console.log(`pages:    ${pagesPassed} of ${targets.length} run only code from the manifest`);

    if (failures.length > 0) {
        for (const failure of failures) console.error(`FAIL ${failure}`);
        throw new Error('the live site does not match the manifest');
    }

    console.log('OK: the live site matches the manifest.');
    if (!manifestPath) {
        console.log('');
        console.log('Note: this manifest came from the site itself, so this only shows that the site is');
        console.log(`consistent. To compare it with the source code, follow ${DEFAULT_ORIGIN}/verify`);
    }
    if (!withNote && pages.length === 0) {
        console.log('Note: the page that decrypts notes was not checked. Add --create-note or --page <link>.');
    }
}

if (import.meta.main) {
    try {
        await main();
    } catch (error) {
        console.error(`FAIL: ${error instanceof Error ? error.message : error}`);
        Deno.exit(1);
    }
}
