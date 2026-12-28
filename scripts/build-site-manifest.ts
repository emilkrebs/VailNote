/**
 * Writes `/.well-known/vailnote-build.json` into the built client output.
 *
 * Runs as the last step of `deno task build`. It hashes every static file the
 * browser can fetch - the JavaScript bundles that run the client-side
 * encryption included - so a live vailnote.com can be compared against it.
 *
 * The output depends only on the commit and the build id: no timestamps or
 * machine details. `.github/workflows/site-attest.yml` rebuilds the deployed
 * commit and requires its manifest to be byte-identical to the live one.
 *
 * The build id must match the value Fresh bakes into the client bundle
 * (`@fresh/build-id`), which is why the env lookup below mirrors it.
 */

import { CSS } from '@deno/gfm';
import { type BuildManifest, sha256Sri } from './verify-site.ts';

export const MANIFEST_SCHEMA = 1;
export const MANIFEST_PATH = '/.well-known/vailnote-build.json';

const CLIENT_DIR = '_fresh/client';
const MANIFEST_DIR = `${CLIENT_DIR}/.well-known`;

/**
 * The commit being built. Read from git only: in GitHub Actions, GITHUB_SHA is
 * the commit that triggered the run, not the one checked out.
 */
async function detectCommit(): Promise<string> {
    try {
        const out = await new Deno.Command(Deno.build.os === 'windows' ? 'git.exe' : 'git', {
            args: ['rev-parse', 'HEAD'],
        }).output();
        if (out.success) return new TextDecoder().decode(out.stdout).trim();
    } catch {
        // Not a git checkout, or git is unavailable.
    }
    return '';
}

/** Same precedence as Fresh's getBuildId(), so the manifest names the deployed build. */
function detectBuildId(commit: string): string {
    const fromEnv = Deno.env.get('DENO_DEPLOYMENT_ID') ??
        Deno.env.get('DENO_DEPLOY_BUILD_ID') ??
        Deno.env.get('GITHUB_SHA') ??
        Deno.env.get('CI_COMMIT_SHA');
    return fromEnv?.trim() || commit;
}

async function listFiles(dir: string, prefix = ''): Promise<string[]> {
    const files: string[] = [];
    for await (const entry of Deno.readDir(dir)) {
        // Skip dotfiles/dot-directories (.well-known holds this manifest;
        // .vite is a build artifact the site does not serve).
        if (entry.name.startsWith('.')) continue;
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory) {
            files.push(...await listFiles(`${dir}/${entry.name}`, relPath));
        } else if (entry.isFile) {
            files.push(relPath);
        }
    }
    return files;
}

async function main(): Promise<void> {
    const files: Record<string, string> = {};
    for (const relPath of (await listFiles(CLIENT_DIR)).sort()) {
        const bytes = await Deno.readFile(`${CLIENT_DIR}/${relPath}`);
        files[`/${relPath}`] = sha256Sri(bytes);
    }

    const commit = await detectCommit();
    if (!commit) console.warn('No git commit found. site-attest.yml will not sign a build that does not name one.');

    const manifest: BuildManifest & { site: string } = {
        schema: MANIFEST_SCHEMA,
        site: 'https://vailnote.com',
        commit,
        buildId: detectBuildId(commit),
        files,
        // routes/privacy.tsx and routes/terms.tsx
        inlineStyles: [sha256Sri(new TextEncoder().encode(CSS))],
    };

    await Deno.mkdir(MANIFEST_DIR, { recursive: true });
    await Deno.writeTextFile(`${CLIENT_DIR}${MANIFEST_PATH}`, `${JSON.stringify(manifest, null, 2)}\n`);

    const count = Object.keys(files).length;
    console.log(`Wrote ${CLIENT_DIR}${MANIFEST_PATH} (${count} files, build ${manifest.buildId || 'unknown'})`);
}

if (import.meta.main) {
    try {
        await Deno.stat(CLIENT_DIR);
    } catch {
        console.error(`Missing ${CLIENT_DIR}. Run this after \`deno task build\`.`);
        Deno.exit(1);
    }
    await main();
}
