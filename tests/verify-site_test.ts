import { assert, assertEquals, assertStringIncludes } from '$std/assert/mod.ts';
import { type BuildManifest, checkFile, checkPage, sha256Sri } from '../scripts/verify-site.ts';

const ORIGIN = 'https://vailnote.com';
const NOTE_PAGE = `${ORIGIN}/abc123`;
const encode = (text: string) => new TextEncoder().encode(text);

const INLINE_CSS = '.markdown-body:before{content:""}';
const manifest: BuildManifest = {
    schema: 1,
    commit: '0'.repeat(40),
    buildId: 'build1',
    files: {
        '/assets/client-entry-A.js': 'sha256-a',
        '/assets/fresh-island__ViewNote-B.js': 'sha256-b',
        '/assets/fresh-island__CreateNoteForm-D.js': 'sha256-d',
        '/assets/client-entry-C.css': 'sha256-c',
    },
    inlineStyles: [sha256Sri(encode(INLINE_CSS))],
};
const HEADERS = {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'self'; form-action 'none'; upgrade-insecure-requests",
};
const BOOT = 'import { boot } from "/assets/client-entry-A.js";' +
    'import ViewNote from "/assets/fresh-island__ViewNote-B.js";' +
    'boot({ViewNote},"[[1],{\\"noteId\\":2},\\"abc\\"]");';
const BOOT_SCRIPT = `<script type="module" nonce="n">${BOOT}</script>`;

function page(body: string): string {
    return `<!DOCTYPE html><html lang="en"><head>
        <link rel="icon" href="/favicon.ico"/>
        <link rel="stylesheet" href="/assets/client-entry-C.css?__frsh_c=build1"/>
        </head><body>${body}</body></html>`;
}

function check(body: string, headers: Record<string, string> = {}, url = NOTE_PAGE) {
    return checkPage(encode(page(body)), new Headers({ ...HEADERS, ...headers }), manifest, url);
}

function assertProblem(problems: string[], expected: string) {
    assert(problems.some((problem) => problem.includes(expected)), `expected "${expected}" in: ${problems.join('\n')}`);
}

Deno.test('verify-site - accepts a genuine page and lists what it loads', () => {
    const report = check(
        `<!--frsh:island:ViewNote:0:--><a href="https://github.com/emilkrebs">GitHub</a>
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" aria-hidden="true"><path d="M0,0Z"></path></svg>
        <form class="x" method="post" autocomplete="off"><select name="expiresIn"><option value="1" selected>1</option>
        </select><button type="submit">Go</button></form><noscript><p>Needs JavaScript</p></noscript>${BOOT_SCRIPT}`,
        { link: '</assets/client-entry-A.js>; rel="modulepreload"; as="script"' },
    );
    assertEquals(report.problems, []);
    assertEquals(report.assets.sort(), [
        '/assets/client-entry-A.js',
        '/assets/client-entry-C.css?__frsh_c=build1',
        '/assets/fresh-island__ViewNote-B.js',
    ]);
});

Deno.test('verify-site - accepts inline CSS the manifest lists', () => {
    const { problems } = check(`<style nonce="n">${INLINE_CSS}</style><p>Policy</p>`, {}, `${ORIGIN}/privacy`);
    assertEquals(problems, []);
});

const LISTED = '/assets/client-entry-A.js';

// Each body is added to an otherwise genuine page.
const rejected: Record<string, [body: string, problem: string, headers?: Record<string, string>]> = {
    'inline script': ['<script>steal(location.hash)</script>', 'unexpected inline <script>'],
    'inline module script': ['<script type="module">steal()</script>', 'unexpected inline <script>'],
    'code appended to the boot script': [`<script type="module">${BOOT}steal()</script>`, 'unexpected inline <script>'],
    'boot script importing an unlisted file': [
        `<script type="module">${BOOT.replace('ViewNote-B', 'ViewNote-X')}</script>`,
        'manifest does not cover',
    ],
    'a second boot script': [BOOT_SCRIPT, 'more than one script starts the page'],
    'unlisted same-origin script': ['<script src="/evil.js"></script>', 'manifest does not cover'],
    'script from another origin': ['<script src="http://localhost:8401/live.js"></script>', 'another origin'],
    'listed script with a query string': [`<script src="${LISTED}?x"></script>`, 'query string'],
    'listed script with inline code': [`<script src="${LISTED}">steal()</script>`, 'unexpected inline <script>'],
    'HTML script with a listed href': [`<script href="${LISTED}">steal()</script>`, 'unexpected inline <script>'],
    'SVG script with a listed src': [`<svg><script src="${LISTED}">steal()</script></svg>`, '<script> inside <svg>'],
    'SVG script with two hrefs': [
        `<svg><script href="/evil.js" xlink:href="${LISTED}"></script></svg>`,
        'unexpected attribute: href="/evil.js"',
    ],
    'SVG animation of a link': ['<svg><a><set attributeName="href" to="x"/></a></svg>', 'unexpected <set>'],
    'script inside a template': ['<template><script>steal()</script></template>', 'unexpected <template>'],
    'event handler': ['<p OnClick="steal()">x</p>', 'unexpected attribute: onclick'],
    'event handler inside select': ['<select><p onclick="steal()"></p></select>', 'unexpected attribute: onclick'],
    'image inside select': ['<select><img src="/x" onerror="steal()"></select>', 'unexpected <img>'],
    'svg inside select': ['<select><svg onload="steal()"></svg></select>', 'unexpected <svg> inside <select>'],
    'iframe inside select': ['<select><iframe srcdoc="x"></iframe></select>', 'unexpected <iframe>'],
    // parse5 ignores <title> here and reads the rest as a comment. Browsers end the title and run the script.
    'script hidden by a title inside select': [
        '<select><title><!--</title><script>steal()</script>--></select>',
        'unexpected <title> inside <select>',
    ],
    'script hidden from visitors without noscript': [
        '<noscript><!--</noscript><script>steal()</script>--><p></p>',
        'unexpected inline <script>',
    ],
    'redirect for visitors without JavaScript': [
        '<noscript><meta http-equiv="refresh" content="0;url=https://evil.example"></noscript>',
        'http-equiv="refresh"',
    ],
    'javascript: URL': ['<a href=" java\nscript:steal()">x</a>', 'javascript: URL'],
    'iframe': ['<iframe srcdoc="x"></iframe>', 'unexpected <iframe>'],
    'base element': ['<base href="https://evil.example/">', 'unexpected <base>'],
    'meta refresh': ['<meta http-equiv="Refresh" content="0;url=https://evil.example">', 'http-equiv="refresh"'],
    'Fresh partials': ['<div f-client-nav></div>', 'unexpected attribute: f-client-nav'],
    'malformed HTML': ['<p class="a"class="b">x</p>', 'malformed HTML'],
    'unlisted stylesheet': ['<link rel="stylesheet" href="/evil.css">', 'manifest does not cover'],
    'unknown link type': ['<link rel="import" href="/evil.html">', 'unexpected <link rel="import">'],
    'inline CSS import': ['<style>@import url(https://evil.example/x.css);</style>', 'unexpected inline <style>'],
    'code added to listed inline CSS': [`<style>${INLINE_CSS}a{top:0}</style>`, 'unexpected inline <style>'],
    'style attribute': ['<p style="position:fixed">x</p>', 'unexpected attribute: style'],
    'form that posts elsewhere': [
        '<form method="post" action="https://evil.example"></form>',
        'unexpected attribute: action',
    ],
    'button that posts elsewhere': [
        '<button formaction="https://evil.example">x</button>',
        'unexpected attribute: formaction',
    ],
    'Link header': ['', 'Link header', { link: '<https://evil.example/x.css>; rel=stylesheet' }],
    'other charset': ['', 'content type', { 'content-type': 'text/html; charset=iso-2022-jp' }],
    'form without a form-action policy': ['<form></form>', 'form-action', {
        'content-security-policy': "default-src 'self'",
    }],
    'form with an overridden form-action policy': ['<form></form>', 'form-action', {
        'content-security-policy': "form-action 'self'; form-action 'none'",
    }],
};

for (const [name, [body, problem, headers]] of Object.entries(rejected)) {
    Deno.test(`verify-site - rejects ${name}`, () => {
        assertProblem(check(body + BOOT_SCRIPT, headers).problems, problem);
    });
}

Deno.test('verify-site - rejects a UTF-16 page', () => {
    // Read as UTF-8 this is text without a single tag, but browsers follow the byte order mark.
    const html = '\uFEFF' + page('<script>steal()</script>');
    const body = new Uint8Array(html.length * 2);
    const view = new DataView(body.buffer);
    for (let i = 0; i < html.length; i++) view.setUint16(i * 2, html.charCodeAt(i), true);
    assertEquals([...body.slice(0, 2)], [0xff, 0xfe]);

    const { problems } = checkPage(body, new Headers(HEADERS), manifest, `${ORIGIN}/privacy`);
    assertEquals(problems, ['the page is not valid UTF-8']);
});

Deno.test('verify-site - rejects pages without the script that keeps notes encrypted', () => {
    assertProblem(check('<p>note</p>').problems, 'does not start ViewNote');
    assertProblem(check(BOOT_SCRIPT, {}, `${ORIGIN}/`).problems, 'does not start CreateNoteForm');

    // The right name, but another file, or never started.
    const wrongFile = BOOT_SCRIPT.replace('fresh-island__ViewNote-B', 'fresh-island__CreateNoteForm-D');
    assertProblem(check(wrongFile).problems, 'does not start ViewNote');
    assertProblem(check(BOOT_SCRIPT.replace('{ViewNote}', '{}')).problems, 'does not start ViewNote');

    assertEquals(
        check(
            BOOT_SCRIPT.replaceAll('ViewNote-B', 'CreateNoteForm-D').replaceAll('ViewNote', 'CreateNoteForm'),
            {},
            `${ORIGIN}/`,
        ).problems,
        [],
    );
});

Deno.test('verify-site - checks served files without following redirects', async () => {
    const code = 'import "./hooks.js";';
    const files = { '/assets/a.js': sha256Sri(encode(code)), '/assets/moved.js': sha256Sri(encode(code)) };
    const server = Deno.serve({ port: 0, hostname: '127.0.0.1', onListen: () => {} }, (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/assets/moved.js') return Response.redirect(new URL('/x/moved.js', url));
        // The bytes match everywhere, except when asked with a query string.
        return new Response(url.search ? 'steal()' : code);
    });
    try {
        const origin = `http://127.0.0.1:${server.addr.port}`;
        const local = { ...manifest, files };
        assertEquals(await checkFile('/assets/a.js', origin, local), undefined);
        assertStringIncludes(await checkFile('/assets/moved.js', origin, local) ?? '', 'redirects to');
        assertStringIncludes(await checkFile('/assets/a.js?__frsh_c=build1', origin, local) ?? '', 'manifest says');
        assertStringIncludes(await checkFile('/assets/other.js', origin, local) ?? '', 'not a file path');
    } finally {
        await server.shutdown();
    }
});
