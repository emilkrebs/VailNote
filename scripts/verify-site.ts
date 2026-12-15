/**
 * Checks that a live VailNote origin serves exactly the files listed in its
 * build manifest (/.well-known/vailnote-build.json).
 *
 *   deno run -A scripts/verify-site.ts [origin] [--manifest <file>]
 *
 * origin defaults to https://vailnote.com. Without --manifest the manifest is
 * fetched from the origin; pass --manifest with the file you checked with
 * `gh attestation verify` to pin the check to a signed manifest instead.
 *
 * Exit code 0 means every file served matches the manifest and every /assets
 * reference in the HTML is covered by it.
 */

const DEFAULT_ORIGIN = 'https://vailnote.com';
const MANIFEST_PATH = '/.well-known/vailnote-build.json';
const PREDICATE_TYPE = 'https://vailnote.com/attestation/live-build/v1';
const SIGNER_WORKFLOW = 'emilkrebs/VailNote/.github/workflows/site-attest.yml';

interface BuildManifest {
    schema: number;
    buildId: string;
    files: Record<string, string>;
}

function usage(): void {
    console.log(`Usage: deno run -A scripts/verify-site.ts [origin] [options]

Checks a live VailNote origin against its build manifest.

Options:
  --manifest <file>  Use a local manifest file instead of fetching it
  -h, --help         Show this help

Example:
  deno run -A scripts/verify-site.ts
  deno run -A scripts/verify-site.ts --manifest vailnote-build.json`);
}

function parseArgs(args: string[]): { origin: string; manifestPath?: string } {
    let origin = DEFAULT_ORIGIN;
    let manifestPath: string | undefined;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '-h' || arg === '--help') {
            usage();
            Deno.exit(0);
        } else if (arg === '--manifest') {
            manifestPath = args[++i];
            if (!manifestPath) {
                console.error('--manifest needs a file path');
                Deno.exit(2);
            }
        } else if (arg.startsWith('--manifest=')) {
            manifestPath = arg.slice('--manifest='.length);
        } else if (arg.startsWith('-')) {
            console.error(`Unknown option: ${arg}`);
            Deno.exit(2);
        } else {
            origin = arg.replace(/\/+$/, '');
        }
    }

    return { origin, manifestPath };
}

async function sha256Sri(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    let binary = '';
    for (const byte of digest) binary += String.fromCharCode(byte);
    return `sha256-${btoa(binary)}`;
}

function fail(message: string): never {
    console.error(`FAIL: ${message}`);
    Deno.exit(1);
}

async function main(): Promise<void> {
    const { origin, manifestPath } = parseArgs(Deno.args);
    const manifestUrl = `${origin}${MANIFEST_PATH}`;

    let raw: string;
    if (manifestPath) {
        raw = await Deno.readTextFile(manifestPath);
    } else {
        const res = await fetch(manifestUrl);
        if (!res.ok) fail(`GET ${manifestUrl} returned ${res.status}`);
        raw = await res.text();
    }

    let manifest: BuildManifest;
    try {
        manifest = JSON.parse(raw) as BuildManifest;
    } catch {
        fail(`${manifestPath ?? manifestUrl} is not valid JSON`);
    }
    if (manifest?.schema !== 1 || typeof manifest.files !== 'object' || manifest.files === null) {
        fail('unrecognised manifest schema');
    }

    const entries = Object.entries(manifest.files);
    console.log(`origin:   ${origin}`);
    console.log(`manifest: buildId ${manifest.buildId || '(none)'}, ${entries.length} files`);
    if (manifestPath) console.log(`source:   ${manifestPath}`);

    let matches = 0;
    let mismatches = 0;
    for (const [path, expected] of entries) {
        if (!path.startsWith('/') || path.startsWith('//')) {
            console.error(`FAIL: manifest path ${JSON.stringify(path)} is not an origin-relative path`);
            mismatches++;
            continue;
        }
        const res = await fetch(`${origin}${path}`);
        if (!res.ok) {
            console.error(`FAIL ${path}: HTTP ${res.status}`);
            mismatches++;
            continue;
        }
        const actual = await sha256Sri(new Uint8Array(await res.arrayBuffer()));
        if (actual !== expected) {
            console.error(`FAIL ${path}: served ${actual}, manifest says ${expected}`);
            mismatches++;
        } else {
            matches++;
        }
    }

    // Cross-check the HTML the browser gets first: every bundle it loads must
    // be covered by the manifest, and its build id must match the manifest's.
    const htmlRes = await fetch(`${origin}/`);
    if (!htmlRes.ok) fail(`GET ${origin}/ returned ${htmlRes.status}`);
    const html = await htmlRes.text();

    const assetRefs = new Set<string>();
    for (const match of html.matchAll(/\/assets\/[A-Za-z0-9_.-]+/g)) assetRefs.add(match[0]);

    let htmlFailures = 0;
    for (const ref of assetRefs) {
        if (!Object.hasOwn(manifest.files, ref)) {
            console.error(`FAIL: HTML references ${ref}, which the manifest does not cover`);
            htmlFailures++;
        }
    }
    const htmlBuildId = html.match(/__frsh_c=([A-Za-z0-9]+)/)?.[1];
    if (htmlBuildId && manifest.buildId && htmlBuildId !== manifest.buildId) {
        console.error(`FAIL: HTML build id ${htmlBuildId} does not match manifest buildId ${manifest.buildId}`);
        htmlFailures++;
    }

    console.log(`files:    ${matches} match, ${mismatches} mismatch`);
    console.log(`html:     ${assetRefs.size} asset refs covered${htmlBuildId ? `, build id ${htmlBuildId}` : ''}`);

    if (mismatches > 0 || htmlFailures > 0) {
        fail('the live site does not match the manifest');
    }

    console.log('OK: the live site matches the manifest.');
    console.log('');
    console.log("Verify the manifest's attestation (GitHub CLI):");
    if (!manifestPath) {
        console.log(`  curl -fsSL ${manifestUrl} -o vailnote-build.json`);
    }
    const file = manifestPath ?? 'vailnote-build.json';
    console.log(`  gh attestation verify ${file} \\`);
    console.log(`    --repo emilkrebs/VailNote \\`);
    console.log(`    --signer-workflow ${SIGNER_WORKFLOW} \\`);
    console.log(`    --predicate-type ${PREDICATE_TYPE}`);
}

if (import.meta.main) {
    await main();
}
