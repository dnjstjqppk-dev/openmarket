// tests/seo_route_coverage_test.mjs
// Soft-404 guard. The edge renderer answers 404 for any /{lang}/{currency}
// path it does not know, so every storefront route must be matched by it.
// The route list is read from the storefront router itself: adding a view
// without teaching services/seo/page-render.js about it fails here.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGateway, createRunner } from './lib/harness.mjs';
import { renderSeoPage, MOVED_PATHS } from '../apps/cloudflare-gateway/src/services/seo/page-render.js';

const t = createRunner('Edge route coverage (soft 404)');
const ROUTER = fs.readFileSync(new URL('../apps/storefront/src/router/index.ts', import.meta.url), 'utf8');
const POLICY_VIEW = fs.readFileSync(new URL('../apps/storefront/src/views/PolicyView.vue', import.meta.url), 'utf8');

const g = await createGateway({
  seedFiles: ['migrations/dev/seed_local_dev.sql'],
  env: { JWT_SECRET: 'e2e-secret-0123456789abcdefghijklmnopqrstu', ENVIRONMENT: 'development', PUBLIC_STOREFRONT_URL: 'https://olmoa.com' }
});
const render = (bare) => renderSeoPage(g.env, 'https://olmoa.com', `/ko/krw${bare}`);

/** Child route paths of the /:lang/:currency record, with sample values for params. */
const SAMPLE = { slug: 'x', seo: '', id: 'x', type: 'shipping' };
const routes = [...ROUTER.matchAll(/\{ path: '([^']*)', name: '([^']+)'/g)]
  .filter(([, , name]) => name !== 'not-found' && name !== 'unprefixed')
  .map(([, p, name]) => ({ name, bare: `/${p}`.replace(/\/:(\w+)\??/g, (_, k) => (SAMPLE[k] ? `/${SAMPLE[k]}` : '')).replace(/\/$/, '') || '/' }));

await t.test('R01 the router parse found the storefront routes', () => {
  assert.ok(routes.length >= 30, `only ${routes.length} routes parsed`);
  assert.ok(routes.some((r) => r.name === 'product'));
});

await t.test('R02 no storefront route answers a 404 from the edge', async () => {
  const dynamic = new Set(['product', 'category', 'seller-store']); // their 404 means "no such row", covered in seo_edge_render_test
  for (const r of routes.filter((x) => !dynamic.has(x.name))) {
    const out = await render(r.bare);
    assert.notEqual(out.status, 404, `${r.name} (${r.bare}) answered 404`);
  }
});

await t.test('R03 unknown paths answer 404 noindex (no soft 404)', async () => {
  for (const bare of ['/nonexistent-xyz', '/policy/zzz', '/channel/nope', '/legal/none']) {
    const out = await render(bare);
    assert.equal(out.status, 404, bare);
    assert.equal(out.head.robots, 'noindex,nofollow');
  }
});

await t.test('R04 client-only redirects answer the same move as a 301', async () => {
  const moved = POLICY_VIEW.match(/const MOVED[^=]*=\s*(\{[^}]*\})/);
  assert.ok(moved, 'PolicyView MOVED map found');
  for (const [k, to] of Object.entries(Function(`return ${moved[1]}`)())) {
    assert.equal(MOVED_PATHS[`/policy/${k}`], to, `/policy/${k}`);
  }
  for (const [from, to] of Object.entries(MOVED_PATHS)) {
    const out = await render(from);
    assert.deepEqual(out, { status: 301, location: `/ko/krw${to}` });
  }
  assert.match(ROUTER, /path: 'profile'[^\n]*my\/settings/, 'router still redirects /profile to /my/settings');
});

t.finish();
