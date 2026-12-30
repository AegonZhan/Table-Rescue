import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';

test('switching input, locale, repeated 402 and retries never revive stale state', async () => {
  const web = file => readFileSync(new URL('../web/' + file, import.meta.url), 'utf8');
  const html = web('index.html');
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /frame-ancestors|\sstyle\s*=/i);
  const nodes = new Map();
  const element = () => ({
    dataset: {}, classList: { add() {}, toggle() {}, remove() {} },
    append() {}, replaceChildren() {}, value: '', textContent: '',
  });
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const selector = '[data-sample]';
  const other = element();
  other.dataset.sample = 'lab_metrics_noisy.pdf';
  const document = {
    documentElement: {}, getElementById: $, createElement: element,
    querySelectorAll: s => s === selector ? [other] : [], querySelector: () => element(),
  };
  const requests = [];
  async function fetch(path, init) {
    if (path.startsWith('/samples/')) return new Response('%PDF-');
    if (path.startsWith('/.well-known')) return Response.json({});
    if (path.endsWith('challenge')) return Response.json({});
    if (path.endsWith('submit')) return Response.json({ receipt: 'grant', credits: 3 });
    requests.push(init.headers);
    if (path.endsWith('rescue') && requests.length !== 2) {
      return Response.json({}, { status: 402, headers: { 'PAYMENT-REQUIRED': btoa('{}') } });
    }
    return Response.json({ source_sha256: 'abcd', tables: [], csv: 'value', data_only: true });
  }
  const app = web('app.js');
  assert.doesNotMatch(app, /innerHTML|insertAdjacentHTML/);
  const ctx = { document, fetch, atob, solveWork: () => ({}) };
  runInNewContext(app.replace(/^import .*\r?\n/, ''), ctx);
  await setImmediate();
  const full = $('btnRescue');
  await full.onclick();
  assert.equal($('gatePanel').hidden, false);
  $('consent').checked = true;
  await $('btnWork').onclick();
  assert.equal($('resultPanel').hidden, false);
  assert.equal($('consent').checked, false);
  assert.equal(requests[1]['X-Access-Receipt'], 'grant');
  $('lang').onclick();
  assert.equal($('grantBadge').textContent, '完整救援');
  await full.onclick();
  assert.equal(requests[2]['X-Access-Receipt'], 'grant');
  await full.onclick();
  assert.equal(requests[3]['X-Access-Receipt'], undefined);
  await $('btnPreview').onclick();
  assert.equal($('gatePanel').hidden, true);
  await other.onclick();
  $('lang').onclick();
  assert.equal($('resultPanel').hidden, true);
  assert.equal($('gatePanel').hidden, true);
  assert.equal($('receiptPanel').hidden, true);
  assert.equal($('status').textContent, 'Ready.');
  assert.equal(ctx.safeStem('CON.pdf'), 'table');
  assert.doesNotMatch(ctx.safeStem('../a\u202eb:x.pdf'), /[^a-z_]/);
  const file = { size: 5242881, name: 'big.pdf' };
  await $('file').onchange({ target: { files: [file] } });
  assert.match($('status').textContent, /5 MiB/);
  assert.equal(full.disabled, true);
});
