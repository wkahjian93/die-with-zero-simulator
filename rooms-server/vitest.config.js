import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { readFileSync } from 'node:fs';

// Wrangler bundles the dashboard as text; do the same in tests.
const htmlAsText = {
  name: 'html-as-text', enforce: 'pre',
  load(id) { if (id.endsWith('.html')) return `export default ${JSON.stringify(readFileSync(id, 'utf8'))}`; }
};

export default defineConfig({
  test: { testTimeout: 30000 },
  plugins: [htmlAsText, cloudflareTest({
    main: './src/public.js',
    miniflare: {
      compatibilityDate: '2026-08-01',
      durableObjects: { WORKSHOP: { className: 'Workshop', useSQLite: true } },
      bindings: { ALLOWED_ORIGINS: 'https://wkahjian93.github.io' }
    }
  })]
});
