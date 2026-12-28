import Header from '../components/Header.tsx';
import PageShell from '../components/PageShell.tsx';

const VERIFY_COMMANDS = `curl -fsSL https://vailnote.com/.well-known/vailnote-build.json -o vailnote-build.json

signed=$(gh attestation verify vailnote-build.json \\
  --repo emilkrebs/VailNote \\
  --signer-workflow emilkrebs/VailNote/.github/workflows/site-attest.yml \\
  --source-ref refs/heads/main \\
  --predicate-type https://vailnote.com/attestation/live-build/v1 \\
  --format json --jq 'map(.verificationResult.statement.predicate) | max_by(.observedAt) | .commit + " " + .observedAt') \\
  && commit=\${signed% *} \\
  && echo "Signed for commit $commit, seen live at \${signed#* }"

git ls-remote https://github.com/emilkrebs/VailNote refs/heads/main

deno run --allow-net=vailnote.com --allow-read=vailnote-build.json \\
  "https://raw.githubusercontent.com/emilkrebs/VailNote/$commit/scripts/verify-site.ts" \\
  --manifest vailnote-build.json --create-note`;

const REBUILD_COMMANDS = `git clone https://github.com/emilkrebs/VailNote && cd VailNote
git checkout "$commit"
DENO_DEPLOYMENT_ID=$(jq -r .buildId ../vailnote-build.json) deno task build
cmp ../vailnote-build.json _fresh/client/.well-known/vailnote-build.json && echo "Identical"`;

const codeBlockClass =
    'mt-4 overflow-x-auto rounded-control border border-line-strong bg-bg p-4 font-mono text-[0.8125rem] leading-relaxed text-ink';
const linkClass = 'text-accent-bright underline underline-offset-2 transition-colors hover:text-ink';

export default function VerifyPage() {
    return (
        <>
            <Header
                title='Verify this build'
                description='Every VailNote deploy is rebuilt from its public source code and compared with the files vailnote.com serves. Check the signed result yourself.'
                canonicalUrl='https://vailnote.com/verify'
            />
            <PageShell width='wide'>
                <p class='font-mono text-sm text-accent-bright'>VERIFIABLE BUILD</p>
                <h1 class='mt-3 text-title'>Verify this build</h1>
                <p class='mt-4 max-w-[65ch] text-[1.0625rem] leading-relaxed text-muted'>
                    VailNote's encryption runs in your browser, so the code your browser runs is the thing worth
                    trusting. Every deploy of this site is rebuilt from the{' '}
                    <a
                        href='https://github.com/emilkrebs/VailNote'
                        target='_blank'
                        rel='noopener noreferrer'
                        class={linkClass}
                    >
                        public repository
                    </a>{' '}
                    and compared with what vailnote.com serves. The result is signed, so you can check it.
                </p>

                <section class='mt-8 rounded-panel border border-line bg-surface p-5 sm:p-8'>
                    <h2 class='text-lg font-semibold text-ink'>How it works</h2>
                    <ol class='mt-4 flex list-decimal flex-col gap-4 pl-5 text-[0.9375rem] leading-relaxed text-muted marker:text-faint'>
                        <li>
                            Every build writes{' '}
                            <a href='/.well-known/vailnote-build.json' class={`font-mono text-[0.875rem] ${linkClass}`}>
                                /.well-known/vailnote-build.json
                            </a>{' '}
                            - the SHA-256 of each static file the site serves, including the JavaScript bundles that do
                            the encryption.
                        </li>
                        <li>
                            After each deploy, a{' '}
                            <a
                                href='https://github.com/emilkrebs/VailNote/blob/main/.github/workflows/site-attest.yml'
                                target='_blank'
                                rel='noopener noreferrer'
                                class={linkClass}
                            >
                                GitHub Actions workflow
                            </a>{' '}
                            builds the same commit from source on its own machine. Its manifest must be identical to the
                            live one, byte for byte.
                        </li>
                        <li>
                            It then downloads every listed file from vailnote.com and checks the hashes. It also checks
                            that the pages, including the one that decrypts notes, load no other scripts.
                        </li>
                        <li>
                            Only if all of that passes, it signs the manifest together with the commit. The signature is
                            stored with GitHub and logged in Sigstore's public transparency log.
                        </li>
                    </ol>
                </section>

                <section class='mt-6 rounded-panel border border-line bg-surface p-5 sm:p-8'>
                    <h2 class='text-lg font-semibold text-ink'>Check it yourself</h2>
                    <p class='mt-2 text-[0.9375rem] text-muted'>
                        Needs the{' '}
                        <a href='https://cli.github.com/' target='_blank' rel='noopener noreferrer' class={linkClass}>
                            GitHub CLI
                        </a>, git and{' '}
                        <a href='https://deno.com/' target='_blank' rel='noopener noreferrer' class={linkClass}>
                            Deno 2
                        </a>.
                    </p>
                    <pre class={codeBlockClass}>
                        <code>{VERIFY_COMMANDS}</code>
                    </pre>
                    <p class='mt-4 text-sm leading-relaxed text-muted'>
                        The <code class='font-mono text-ink'>gh</code>{' '}
                        command fails unless this repository's workflow signed the manifest from the main branch. The
                        Deno script comes from the signed commit and can only reach vailnote.com. It fails if a listed
                        file differs, or if a page it checks contains any script, style or markup it does not expect. To
                        check the page that decrypts notes, it creates a note of random bytes that expires after 10
                        minutes.
                    </p>
                    <p class='mt-4 text-sm leading-relaxed text-muted'>
                        Signatures do not expire, so compare the signed commit with the latest one on main, which{' '}
                        <code class='font-mono text-ink'>git ls-remote</code>{' '}
                        prints. They should be the same, except for a few minutes after a new commit.
                    </p>

                    <h3 class='mt-8 font-semibold text-ink'>Or rebuild it yourself</h3>
                    <p class='mt-2 text-[0.9375rem] text-muted'>
                        This removes GitHub Actions from the chain: you compare the live manifest with your own build.
                        Also needs jq.
                    </p>
                    <pre class={codeBlockClass}>
                        <code>{REBUILD_COMMANDS}</code>
                    </pre>
                </section>

                <section class='mt-6 rounded-panel border border-line bg-surface p-5 sm:p-8'>
                    <h2 class='text-lg font-semibold text-ink'>What it can and cannot tell you</h2>
                    <p class='mt-3 text-[0.9375rem] leading-relaxed text-muted'>
                        A passing check means the scripts, styles and other static files you were served are the ones
                        the public source code builds to, and the pages you checked ran no other scripts.
                    </p>
                    <ul class='mt-4 flex list-disc flex-col gap-3 pl-5 text-[0.9375rem] leading-relaxed text-muted marker:text-faint'>
                        <li>
                            It does not cover the code running on the server. That is why notes are encrypted before
                            they leave your browser.
                        </li>
                        <li>
                            An older build stays validly signed. A compromised server could go back to one with a known
                            bug, which is why you compare the commit with the latest one.
                        </li>
                        <li>
                            It describes the responses you got when you ran it. A compromised server could send
                            different code later, or only to certain visitors.
                        </li>
                        <li>
                            This page comes from the same server it describes, so run the commands instead of taking its
                            word for it.
                        </li>
                    </ul>
                    <p class='mt-4 text-[0.9375rem] leading-relaxed text-muted'>
                        If you need more than that, the{' '}
                        <a
                            href='https://github.com/emilkrebs/VailNote#readme'
                            target='_blank'
                            rel='noopener noreferrer'
                            class={linkClass}
                        >
                            command-line client
                        </a>{' '}
                        encrypts and decrypts without loading any code from this site.
                    </p>
                </section>
            </PageShell>
        </>
    );
}
