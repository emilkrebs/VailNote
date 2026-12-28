/**
 * Writes `/.well-known/vailnote-build.json` into the built client output.
 *
 * Runs as the last step of `deno task build`. It hashes every static file the
 * browser can fetch - the JavaScript bundles that run the client-side
 * encryption included - so a live vailnote.com can be compared against it.
 *
 * The output depends only on the source and the build id: no timestamps or
 * machine details. `.github/workflows/site-attest.yml` rebuilds the deployed
 * commit and requires its manifest to be byte-identical to the live one.
 *
 * The build id must match the value Fresh bakes into the client bundle
 * (`@fresh/build-id`), which is why the env lookup below mirrors it.
 */

export const MANIFEST_SCHEMA = 1;
export const MANIFEST_PATH = '/.well-known/vailnote-build.json';

const CLIENT_DIR = '_fresh/client';
const MANIFEST_DIR = `${CLIENT_DIR}/.well-known`;

async function sha256Sri(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    let binary = '';
    for (const byte of digest) binary += String.fromCharCode(byte);
    return `sha256-${btoa(binary)}`;
}

/** Same precedence as Fresh's getBuildId(), so the manifest names the deployed build. */
async function detectBuildId(): Promise<string> {
    const fromEnv = Deno.env.get('DENO_DEPLOYMENT_ID') ??
        Deno.env.get('DENO_DEPLOY_BUILD_ID') ??
        Deno.env.get('GITHUB_SHA') ??
        Deno.env.get('CI_COMMIT_SHA');
    if (fromEnv?.trim()) return fromEnv.trim();

    try {
        const out = await new Deno.Command(Deno.build.os === 'windows' ? 'git.exe' : 'git', {
            args: ['rev-parse', 'HEAD'],
        }).output();
        if (out.success) return new TextDecoder().decode(out.stdout).trim();
    } catch {
        // Not a git checkout (or git is unavailable) - leave the build id empty.
    }
    return '';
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
        files[`/${relPath}`] = await sha256Sri(bytes);
    }

    const manifest = {
        schema: MANIFEST_SCHEMA,
        site: 'https://vailnote.com',
        buildId: await detectBuildId(),
        files,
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
