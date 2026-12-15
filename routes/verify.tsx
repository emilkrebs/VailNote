import Header from '../components/Header.tsx';
import PageShell from '../components/PageShell.tsx';

const VERIFY_COMMANDS = `curl -fsSL https://vailnote.com/.well-known/vailnote-build.json -o vailnote-build.json

gh attestation verify vailnote-build.json \\
  --repo emilkrebs/VailNote \\
  --signer-workflow emilkrebs/VailNote/.github/workflows/site-attest.yml \\
  --predicate-type https://vailnote.com/attestation/live-build/v1

deno run -A https://raw.githubusercontent.com/emilkrebs/VailNote/main/scripts/verify-site.ts \\
  --manifest vailnote-build.json`;

const linkClass = 'text-accent-bright underline underline-offset-2 transition-colors hover:text-ink';

export default function VerifyPage() {
    return (
        <>
            <Header
                title='Verify this build'
                description='VailNote publishes a signed manifest of the files vailnote.com serves, so anyone can check the code their browser runs against the open-source repository.'
                canonicalUrl='https://vailnote.com/verify'
            />
            <PageShell width='wide'>
                <p class='font-mono text-sm text-accent-bright'>VERIFIABLE BUILD</p>
                <h1 class='mt-3 text-title'>Verify this build</h1>
                <p class='mt-4 max-w-[65ch] text-[1.0625rem] leading-relaxed text-muted'>
                    VailNote's encryption runs in your browser, so the code your browser runs is the thing worth
                    trusting. Every deploy of this site is built from the{' '}
                    <a
                        href='https://github.com/emilkrebs/VailNote'
                        target='_blank'
                        rel='noopener noreferrer'
                        class={linkClass}
                    >
                        public repository
                    </a>, with a signed record of the exact files it serves.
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
                            When Deno Deploy routes a new build, a{' '}
                            <a
                                href='https://github.com/emilkrebs/VailNote/blob/main/.github/workflows/site-attest.yml'
                                target='_blank'
                                rel='noopener noreferrer'
                                class={linkClass}
                            >
                                GitHub Actions workflow
                            </a>{' '}
                            fetches that manifest from vailnote.com, re-hashes every file it lists, and checks the live
                            bytes match.
                        </li>
                        <li>
                            The workflow signs the manifest with a Sigstore attestation that records the Deno Deploy
                            revision and the commit it was built from. The signature is stored with GitHub and logged in
                            Sigstore's public transparency log.
                        </li>
                    </ol>
                </section>

                <section class='mt-6 rounded-panel border border-line bg-surface p-5 sm:p-8'>
                    <h2 class='text-lg font-semibold text-ink'>Check it yourself</h2>
                    <p class='mt-2 text-[0.9375rem] text-muted'>
                        Needs the{' '}
                        <a href='https://cli.github.com/' target='_blank' rel='noopener noreferrer' class={linkClass}>
                            GitHub CLI
                        </a>{' '}
                        and{' '}
                        <a href='https://deno.com/' target='_blank' rel='noopener noreferrer' class={linkClass}>
                            Deno 2
                        </a>.
                    </p>
                    <pre class='mt-4 overflow-x-auto rounded-control border border-line-strong bg-bg p-4 font-mono text-[0.8125rem] leading-relaxed text-ink'>
                        <code>{VERIFY_COMMANDS}</code>
                    </pre>
                    <p class='mt-4 text-sm leading-relaxed text-muted'>
                        The <code class='font-mono text-ink'>gh</code>{' '}
                        command fails unless the manifest was signed by this repository's{' '}
                        <code class='font-mono text-ink'>site-attest.yml</code>{' '}
                        workflow, and prints the commit and Deploy revision it was signed for. The Deno script fails
                        unless every file vailnote.com serves matches that manifest and every bundle the page loads is
                        covered by it.
                    </p>
                </section>

                <section class='mt-6 rounded-panel border border-line bg-surface p-5 sm:p-8'>
                    <h2 class='text-lg font-semibold text-ink'>What it can and cannot tell you</h2>
                    <p class='mt-3 text-[0.9375rem] leading-relaxed text-muted'>
                        If any byte the site serves changes without a matching signed manifest, the check fails -
                        whether the change came from a bug or from someone who reached the server. A signature cannot
                        stop a server from sending different code, and this page is served by the same server it
                        describes: run the commands rather than take them on faith.
                    </p>
                </section>
            </PageShell>
        </>
    );
}
