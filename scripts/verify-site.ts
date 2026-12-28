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
import { type DefaultTreeAdapterTypes, html as html5, Parser, type Token } from 'npm:parse5@8.1.1';
import { createHash } from 'node:crypto';

const DEFAULT_ORIGIN = 'https://vailnote.com';
const MANIFEST_PATH = '/.well-known/vailnote-build.json';
const REQUEST_TIMEOUT_MS = 20_000;

/** Pages checked on every run. The last one does not exist, so it covers the error page. */
const DEFAULT_PAGES = ['/', '/verify', '/privacy', '/terms', '/verify-site-missing-note'];

export interface BuildManifest {
    schema: number;
    /** Git commit the build was made from. Empty if the build had no git metadata. */
    commit: string;
    buildId: string;
    /** SHA-256 of every file the site serves, by path. */
    files: Record<string, string>;
    /** SHA-256 of every inline <style> the pages may contain. */
    inlineStyles: string[];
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

/**
 * Every element VailNote pages contain, with the attributes each may have besides
 * the global ones. Anything else is reported. This is an allowlist because the
 * ways to run code from HTML are too many to list, and browsers keep adding more.
 */
const ELEMENTS: Record<string, string[]> = {
    // Document
    html: [],
    head: [],
    title: [],
    meta: ['charset', 'content', 'http-equiv', 'name', 'property'],
    link: ['href', 'rel', 'sizes', 'type'],
    script: ['nonce', 'src', 'type'],
    style: ['nonce'],
    noscript: [],
    body: [],
    // Content
    a: ['href', 'rel', 'target'],
    ...Object.fromEntries(
        ('article br code dd div dl dt em figcaption figure footer h1 h2 h3 header hr li main nav ol p pre section ' +
            'span strong ul').split(' ').map((name) => [name, []]),
    ),
    // Forms, without `action` and `formaction`: the scripts send notes, never the browser.
    form: ['autocomplete', 'method'],
    label: ['for'],
    input: ['autocomplete', 'autofocus', 'helptext', 'name', 'placeholder', 'required', 'type'],
    textarea: ['name', 'placeholder', 'required'],
    select: ['helptext', 'name'],
    option: ['selected', 'value'],
    button: ['type'],
    // Icons
    svg: ['fill', 'height', 'viewbox', 'width', 'xmlns'],
    path: ['d', 'fill-rule'],
};
const GLOBAL_ATTRIBUTE = /^(?:class|id|lang|role|tabindex|title|aria-[a-z]+|data-[a-z-]+)$/;

/** The only elements allowed inside <svg>, where names like `script` and `a` follow different rules. */
const SVG_ELEMENTS = new Set(['svg', 'path']);

/** Link types that make the browser load code or styles, and ones that do not. */
const LOADING_RELS = new Set(['stylesheet', 'modulepreload', 'preload', 'prefetch']);
const PASSIVE_RELS = new Set(['icon', 'apple-touch-icon', 'canonical', 'manifest']);

const HTTP_EQUIVS = new Set(['referrer-policy', 'x-dns-prefetch-control']);

/** The island a page cannot protect notes without, if any. */
function requiredIsland(pathname: string): string | undefined {
    if (pathname === '/') return 'CreateNoteForm';
    // Every page that is not a known one shows a note.
    return DEFAULT_PAGES.includes(pathname) ? undefined : 'ViewNote';
}

function startsIsland(bootScript: string, island: string): boolean {
    const [imports, call] = bootScript.split('boot({');
    return new RegExp(`import ${island} from "/assets/fresh-island__${island}-[\\w-]+\\.js";`).test(imports) &&
        call.split('}')[0].split(',').includes(island);
}

/** Whether the response's Content-Security-Policy stops the browser from submitting any form. */
function blocksFormSubmission(headers: Headers): boolean {
    return (headers.get('content-security-policy') ?? '').toLowerCase().split(',').some((policy) => {
        const directives = policy.split(';').map((directive) => directive.trim().split(/\s+/));
        // Browsers use the first directive of each name.
        return directives.find(([name]) => name === 'form-action')?.join(' ') === "form-action 'none'";
    });
}

/**
 * Reports each start tag as written in the source. The finished tree is not
 * enough: parse5 leaves some tags out of it that browsers keep, and merges
 * attributes such as `href` and `xlink:href`.
 */
class PageParser extends Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap> {
    onTag?: (name: string, attrs: Token.Attribute[], inSelect: boolean) => void;
    #inSelect = false;

    override onStartTag(token: Token.TagToken): void {
        this.onTag?.(token.tagName, token.attrs, this.#inSelect);
        if (token.tagName === 'select') this.#inSelect = true;
        super.onStartTag(token);
    }

    override onEndTag(token: Token.TagToken): void {
        if (token.tagName === 'select') this.#inSelect = false;
        super.onEndTag(token);
    }
}

function shorten(text: string): string {
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return oneLine.length > 100 ? `${oneLine.slice(0, 100)}...` : oneLine;
}

/** Checks one page's body and headers against an allowlist of what VailNote pages contain. */
export function checkPage(
    body: Uint8Array<ArrayBuffer>,
    headers: Headers,
    manifest: BuildManifest,
    pageUrl: string,
): PageReport {
    // A set, because the page is parsed twice.
    const problems = new Set<string>();
    const assets = new Set<string>();
    const { origin, pathname } = new URL(pageUrl);

    function requireAsset(ref: string, source: string): void {
        let url: URL;
        try {
            url = new URL(ref, pageUrl);
        } catch {
            problems.add(`${source} has an invalid URL: ${shorten(ref)}`);
            return;
        }
        if (url.origin !== origin) {
            problems.add(`${source} loads from another origin: ${shorten(ref)}`);
        } else if (!Object.hasOwn(manifest.files, url.pathname)) {
            problems.add(`${source} loads a file the manifest does not cover: ${shorten(ref)}`);
        } else if (url.search && url.search !== `?__frsh_c=${manifest.buildId}`) {
            problems.add(`${source} has an unexpected query string: ${shorten(ref)}`);
        } else {
            assets.add(`${url.pathname}${url.search}`);
        }
    }

    const contentType = (headers.get('content-type') ?? '').toLowerCase().replace(/\s+/g, '');
    if (contentType !== 'text/html;charset=utf-8') problems.add(`unexpected content type: ${contentType || '(none)'}`);
    if (headers.has('refresh')) problems.add('the response has a Refresh header');
    for (const part of (headers.get('link') ?? '').split(/,(?=\s*<)/)) {
        if (!part.trim()) continue;
        const ref = part.match(/^\s*<([^>]*)>/)?.[1];
        if (ref === undefined) problems.add(`unreadable Link header: ${shorten(part)}`);
        else requireAsset(ref, 'Link header');
    }

    // A UTF-16 byte order mark overrides the charset above in browsers. Its bytes
    // are never valid UTF-8, so a strict decoder rejects them.
    let html: string;
    try {
        html = new TextDecoder('utf-8', { fatal: true }).decode(body);
    } catch {
        problems.add('the page is not valid UTF-8');
        return { problems: [...problems], assets: [...assets] };
    }

    function checkTag(name: string, tagAttrs: Token.Attribute[], inSelect: boolean): void {
        if (!Object.hasOwn(ELEMENTS, name)) {
            problems.add(`unexpected <${name}> element`);
            return;
        }
        // Current browsers keep other elements here, but parse5 drops them and can then misread what follows.
        if (inSelect && name !== 'option') problems.add(`unexpected <${name}> inside <select>`);

        const attrs = new Map(tagAttrs.map((attr) => [attr.name, attr.value]));
        for (const [attr, value] of attrs) {
            if (!GLOBAL_ATTRIBUTE.test(attr) && !ELEMENTS[name].includes(attr)) {
                problems.add(`<${name}> has an unexpected attribute: ${attr}="${shorten(value)}"`);
            }
            // Browsers ignore whitespace and control characters in the scheme.
            // deno-lint-ignore no-control-regex
            if (/^javascript:/i.test(value.replace(/[\u0000-\u0020]+/g, ''))) {
                problems.add(`<${name}> has a javascript: URL in ${attr}`);
            }
        }

        const httpEquiv = attrs.get('http-equiv')?.trim().toLowerCase();
        if (httpEquiv !== undefined && !HTTP_EQUIVS.has(httpEquiv)) {
            problems.add(`unexpected <meta http-equiv="${httpEquiv}">`);
        }
        if (name === 'link') {
            const rels = (attrs.get('rel') ?? '').toLowerCase().trim().split(/\s+/);
            for (const rel of rels) {
                if (LOADING_RELS.has(rel)) requireAsset(attrs.get('href') ?? '', '<link>');
                else if (!PASSIVE_RELS.has(rel)) problems.add(`unexpected <link rel="${rel}">`);
            }
        }
        if (name === 'form' && !blocksFormSubmission(headers)) {
            problems.add("<form> could send a note unencrypted: the Content-Security-Policy lacks form-action 'none'");
        }
        if (name === 'script' && attrs.has('src')) requireAsset(attrs.get('src')!, '<script>');
    }

    function checkTree(bootScripts: string[], node: DefaultTreeAdapterTypes.Node): void {
        if ('tagName' in node) {
            const code = node.childNodes.map((child) => 'value' in child ? child.value : '').join('');
            if (node.namespaceURI !== html5.NS.HTML) {
                if (!SVG_ELEMENTS.has(node.tagName)) problems.add(`unexpected <${node.tagName}> inside <svg>`);
            } else if (node.tagName === 'style') {
                const hash = sha256Sri(new TextEncoder().encode(code));
                if (!manifest.inlineStyles.includes(hash)) problems.add(`unexpected inline <style>: ${shorten(code)}`);
            } else if (node.tagName === 'script') {
                const isBoot = BOOT_SCRIPT.test(code) &&
                    node.attrs.some((attr) => attr.name === 'type' && attr.value === 'module') &&
                    !node.attrs.some((attr) => attr.name === 'src');
                if (isBoot) {
                    bootScripts.push(code);
                    for (const match of code.matchAll(BOOT_IMPORT)) requireAsset(match[1], 'inline <script>');
                } else if (code.trim() || !node.attrs.some((attr) => attr.name === 'src')) {
                    problems.add(`unexpected inline <script>: ${shorten(code) || '(empty)'}`);
                }
            }
        }
        if ('childNodes' in node) { for (const child of node.childNodes) checkTree(bootScripts, child); }
    }

    // <noscript> hides its content from one kind of visitor and can swallow the
    // markup after it for the other, so check what both get.
    for (const scriptingEnabled of [true, false]) {
        const parser = new PageParser({
            scriptingEnabled,
            // VailNote's pages have none, and they are where parsers tend to disagree.
            onParseError: ({ code }) => problems.add(`malformed HTML: ${code}`),
        });
        parser.onTag = checkTag;
        parser.tokenizer.write(html, true);

        const bootScripts: string[] = [];
        checkTree(bootScripts, parser.document);
        if (bootScripts.length > 1) problems.add('more than one script starts the page');

        const island = requiredIsland(pathname);
        if (island && !bootScripts.some((code) => startsIsland(code, island))) {
            problems.add(`the page does not start ${island}, the script that keeps notes encrypted`);
        }
    }

    return { problems: [...problems], assets: [...assets] };
}

export function sha256Sri(bytes: Uint8Array): string {
    return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

/**
 * Compares the bytes served at `ref` (path plus optional query) with the manifest.
 * Returns the problem, if there is one.
 */
export async function checkFile(ref: string, origin: string, manifest: BuildManifest): Promise<string | undefined> {
    const url = new URL(ref, origin);
    if (url.origin !== origin || !Object.hasOwn(manifest.files, url.pathname)) {
        return `${ref}: not a file path on ${origin}`;
    }
    // Following a redirect would hide it, and scripts resolve their relative
    // imports against the address they were redirected to.
    const res = await request(url.href, { redirect: 'manual' });
    const actual = sha256Sri(new Uint8Array(await res.arrayBuffer()));
    if (res.status >= 300 && res.status < 400) return `${ref}: redirects to ${res.headers.get('location')}`;
    if (!res.ok) return `${ref}: HTTP ${res.status}`;
    const expected = manifest.files[url.pathname];
    return actual === expected ? undefined : `${ref}: served ${actual}, manifest says ${expected}`;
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
    if (
        manifest?.schema !== 1 || typeof manifest.files !== 'object' || manifest.files === null ||
        !Array.isArray(manifest.inlineStyles)
    ) {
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
    console.log(
        `manifest: ${manifestPath ?? manifestUrl} (build ${manifest.buildId || 'unknown'}, commit ${
            manifest.commit || 'unknown'
        })`,
    );

    async function checkFiles(refs: string[]): Promise<void> {
        const results = await Promise.all(refs.map((ref) => checkFile(ref, origin, manifest)));
        failures.push(...results.filter((problem) => problem !== undefined));
    }

    await checkFiles(entries.map(([path]) => path));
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
        const body = new Uint8Array(await res.arrayBuffer());
        const { problems, assets } = checkPage(body, res.headers, manifest, url.href);
        if (res.status >= 300 && res.status < 400) problems.push(`redirects to ${res.headers.get('location')}`);
        if (!res.ok && target !== DEFAULT_PAGES.at(-1)) problems.push(`HTTP ${res.status}`);

        if (problems.length === 0) pagesPassed++;
        failures.push(...problems.map((problem) => `page ${url.pathname}: ${problem}`));
        for (const asset of assets) if (asset.includes('?')) queried.add(asset);
    }
    // A server can answer /x and /x?y differently, so hash those as referenced.
    await checkFiles([...queried]);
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
