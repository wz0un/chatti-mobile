import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
    plugins: [
        cloudflareTest({
            wrangler: { configPath: './wrangler.toml' },
        }),
    ],
    test: {
        // Standalone node:test suite (plain `node --test`), not a Vitest file.
        exclude: [...configDefaults.exclude, 'src/authz.node.test.js'],
    },
});
