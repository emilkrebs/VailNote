import { defineConfig, type Plugin } from 'vite';
import { fresh } from '@fresh/plugin-vite';
import tailwindcss from '@tailwindcss/vite';

/**
 * Fresh lists islands in the order the filesystem returns them, and Rollup
 * orders modules inside shared chunks by entry order. The same commit could
 * therefore build to different bytes on different machines, which would break
 * the rebuild-and-compare check in .github/workflows/site-attest.yml.
 */
function stableEntryOrder(): Plugin {
    return {
        name: 'vailnote:stable-entry-order',
        enforce: 'post',
        options(options) {
            const { input } = options;
            if (!input || typeof input === 'string' || Array.isArray(input)) return null;
            const entries = Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
            return { ...options, input: Object.fromEntries(entries) };
        },
    };
}

export default defineConfig({
    envDir: '.',
    resolve: {
        alias: {
            $fonts: '/static/fonts',
        },
    },
    plugins: [
        fresh(),
        tailwindcss(),
        stableEntryOrder(),
    ],
});
