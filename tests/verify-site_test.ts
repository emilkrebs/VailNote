import { assertEquals, assertStringIncludes } from '$std/assert/mod.ts';
import { type BuildManifest, checkPage } from '../scripts/verify-site.ts';

const PAGE = 'https://vailnote.com/abc123';
const manifest: BuildManifest = {
    schema: 1,
    buildId: 'build1',
    files: {
        '/assets/client-entry-A.js': 'sha256-a',
        '/assets/fresh-island__ViewNote-B.js': 'sha256-b',
        '/assets/client-entry-C.css': 'sha256-c',
    },
};
const BOOT = 'import { boot } from "/assets/client-entry-A.js";' +
    'import ViewNote from "/assets/fresh-island__ViewNote-B.js";' +
    'boot({ViewNote},"[[1],{\\"noteId\\":2},\\"abc\\"]");';

function check(body: string, headers: Record<string, string> = {}) {
    const html = `<!DOCTYPE html><html><head>
        <link rel="icon" href="/favicon.ico"/>
        <link rel="stylesheet" href="/assets/client-entry-C.css?__frsh_c=build1"/>
        </head><body>${body}<script type="module" nonce="n">${BOOT}</script></body></html>`;
    return checkPage(html, new Headers({ 'content-type': 'text/html; charset=utf-8', ...headers }), manifest, PAGE);
}

Deno.test('verify-site - accepts a genuine page and lists what it loads', () => {
    const report = check('<a href="https://github.com/emilkrebs">GitHub</a>', {
        link: '</assets/client-entry-A.js>; rel="modulepreload"; as="script"',
    });
    assertEquals(report.problems, []);
    assertEquals(report.assets.sort(), [
        '/assets/client-entry-A.js',
        '/assets/client-entry-C.css?__frsh_c=build1',
        '/assets/fresh-island__ViewNote-B.js',
    ]);
});

const rejected: Record<string, [body: string, problem: string, headers?: Record<string, string>]> = {
    'inline script': ['<script>steal(location.hash)</script>', 'unexpected inline <script>'],
    'inline module script': ['<script type="module">steal()</script>', 'unexpected inline <script>'],
    'code appended to the boot script': [`<script type="module">${BOOT}steal()</script>`, 'unexpected inline <script>'],
    'boot script importing an unlisted file': [
        `<script type="module">${BOOT.replace('ViewNote-B', 'ViewNote-X')}</script>`,
        'manifest does not cover',
    ],
    'unlisted same-origin script': ['<script src="/evil.js"></script>', 'manifest does not cover'],
    'script from another origin': ['<script src="http://localhost:8401/live.js"></script>', 'another origin'],
    'listed script with a query string': ['<script src="/assets/client-entry-A.js?x"></script>', 'query string'],
    'script inside a template': ['<template><script>steal()</script></template>', 'unexpected inline <script>'],
    'script inside svg': ['<svg><script href="/evil.js"></script></svg>', 'manifest does not cover'],
    'event handler': ['<img src="/logo.png" OnError="steal()">', 'inline event handler'],
    'javascript: URL': ['<a href=" java\nscript:steal()">x</a>', 'javascript: URL'],
    'iframe': ['<iframe srcdoc="x"></iframe>', 'unexpected <iframe>'],
    'base element': ['<base href="https://evil.example/">', 'unexpected <base>'],
    'meta refresh': ['<meta http-equiv="Refresh" content="0;url=https://evil.example">', 'refresh'],
    'Fresh partials': ['<div f-client-nav></div>', 'Fresh partials'],
    'unlisted stylesheet': ['<link rel="stylesheet" href="/evil.css">', 'manifest does not cover'],
    'Link header': ['', 'Link header', { link: '<https://evil.example/x.css>; rel=stylesheet' }],
    'other charset': ['', 'content type', { 'content-type': 'text/html; charset=iso-2022-jp' }],
};

for (const [name, [body, problem, headers]] of Object.entries(rejected)) {
    Deno.test(`verify-site - rejects ${name}`, () => {
        const { problems } = check(body, headers);
        assertEquals(problems.length, 1, problems.join('\n'));
        assertStringIncludes(problems[0], problem);
    });
}
