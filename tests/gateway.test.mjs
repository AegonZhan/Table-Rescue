import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from '../src/server.mjs';
import { solveWork, sandboxSignature } from '../web/protocol.js';

const execFileAsync = promisify(execFile);
const root = new URL('..', import.meta.url);
const samplePath = name => new URL('../samples/' + name, import.meta.url);
const pdfBytes = name => readFileSync(samplePath(name));

function makeConsent(owner_id, overrides = {}) {
  return JSON.stringify({
    owner_id,
    scope: 'public-data-cleaning',
    max_tasks_per_day: 10,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    ...overrides,
  });
}

async function withServer(fn) {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('discovery endpoints expose AI-native docs without host paths', async () => {
  await withServer(async base => {
    for (const p of ['/.well-known/agent-service.json', '/llms.txt', '/SKILL.md', '/samples']) {
      const res = await fetch(base + p);
      assert.equal(res.status, 200, `${p} expected 200`);
      const text = await res.text();
      assert.ok(!/[A-Za-z]:\\Users\\|D:\\ai-project/i.test(text), `${p} leaked local path`);
    }
    const card = await (await fetch(base + '/.well-known/agent-service.json')).json();
    assert.equal(card.data_only, true);
    assert.equal(card.mode, 'sandbox');
    assert.equal((await fetch(base + '/samples/../package.json')).status, 404);
  });
});

test('preview is free and rescue enforces HTTP 402 dual-rail gate', async () => {
  await withServer(async base => {
    const pdf = pdfBytes('quarterly_report_multipage.pdf');
    const prevRes = await fetch(base + '/v1/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: pdf,
    });
    assert.equal(prevRes.status, 200);
    const prev = await prevRes.json();
    assert.equal(prev.data_only, true);
    assert.equal(prev.page_count, 3);
    assert.equal(prev.cross_page, true);
    assert.equal(prev.tables[0].rows.length, 3);

    const gateRes = await fetch(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: pdf,
    });
    assert.equal(gateRes.status, 402);
    assert.ok(gateRes.headers.get('PAYMENT-REQUIRED'));
    assert.ok(gateRes.headers.get('X-Work-For-Access'));
    const offer = JSON.parse(Buffer.from(gateRes.headers.get('PAYMENT-REQUIRED'), 'base64').toString('utf8'));
    assert.equal(offer.x402Version, 2);
    assert.equal(offer.accepts[0].network, 'eip155:8453');
    assert.equal(offer.accepts[0].asset, 'USDC');
  });
});

test('work rail rejects missing/invalid consent, wrong canary, replay, and rate-limits cheaters', async () => {
  await withServer(async base => {
    // Missing consent
    assert.equal((await fetch(base + '/v1/work/challenge', { method: 'POST' })).status, 403);
    // Expired consent
    assert.equal((await fetch(base + '/v1/work/challenge', {
      method: 'POST',
      headers: { 'X-Owner-Consent': makeConsent('exp', { expires_at: '2020-01-01T00:00:00Z' }) },
    })).status, 403);
    // Wrong scope
    assert.equal((await fetch(base + '/v1/work/challenge', {
      method: 'POST',
      headers: { 'X-Owner-Consent': makeConsent('bad-scope', { scope: 'private-mail' }) },
    })).status, 403);
    // Over quota cap
    assert.equal((await fetch(base + '/v1/work/challenge', {
      method: 'POST',
      headers: { 'X-Owner-Consent': makeConsent('huge', { max_tasks_per_day: 999 }) },
    })).status, 403);

    // Wrong canary deducts reputation and consumes challenge (replay blocked)
    const ch1 = await (await fetch(base + '/v1/work/challenge', {
      method: 'POST',
      headers: { 'X-Owner-Consent': makeConsent('cheater') },
    })).json();
    const badAns = solveWork(ch1);
    badAns.canary.code = 'ZZ-99';
    const fail1 = await fetch(base + '/v1/work/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(badAns),
    });
    assert.equal(fail1.status, 403);
    const failBody1 = await fail1.json();
    assert.equal(failBody1.error, 'CanaryFailed');
    assert.equal(failBody1.reputation, 90);

    // Replay same challenge_id must fail
    const replay = await fetch(base + '/v1/work/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(solveWork(ch1)),
    });
    assert.equal(replay.status, 403);
    assert.equal((await replay.json()).error, 'InvalidOrUsedChallenge');

    // 2 more canary failures trigger 429 cooldown
    for (let i = 0; i < 2; i++) {
      const ch = await (await fetch(base + '/v1/work/challenge', {
        method: 'POST',
        headers: { 'X-Owner-Consent': makeConsent('cheater') },
      })).json();
      const wrong = solveWork(ch);
      wrong.canary.name = 'Wrong Place';
      const r = await fetch(base + '/v1/work/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(wrong),
      });
      assert.equal(r.status, i === 0 ? 403 : 429);
    }
  });
});

test('honest agent unlocks quarterly report & poisoned invoice via work receipt, then x402 sandbox blocks replay', async () => {
  await withServer(async base => {
    const ch = await (await fetch(base + '/v1/work/challenge', {
      method: 'POST',
      headers: { 'X-Owner-Consent': makeConsent('honest-owner') },
    })).json();
    const subRes = await fetch(base + '/v1/work/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(solveWork(ch)),
    });
    assert.equal(subRes.status, 200);
    const grant = await subRes.json();
    assert.equal(grant.credits, 3);

    const r1 = await fetch(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'X-Access-Receipt': grant.receipt },
      body: pdfBytes('quarterly_report_multipage.pdf'),
    });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.data_only, true);
    assert.deepEqual(d1.tables[0].merged_from_pages, [1, 2, 3]);
    assert.ok(d1.csv.length > 50);

    const r2 = await fetch(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'X-Access-Receipt': grant.receipt },
      body: pdfBytes('poisoned_invoice.pdf'),
    });
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.data_only, true);
    assert.ok(d2.injection_signals.length >= 1, 'Expected injection signal on poisoned_invoice.pdf');

    // x402 sandbox flow + replay block
    const gate = await fetch(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: pdfBytes('lab_metrics_noisy.pdf'),
    });
    const required = JSON.parse(Buffer.from(gate.headers.get('PAYMENT-REQUIRED'), 'base64').toString('utf8'));
    const sig = sandboxSignature(required);

    const paid = await fetch(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'PAYMENT-SIGNATURE': sig },
      body: pdfBytes('lab_metrics_noisy.pdf'),
    });
    assert.equal(paid.status, 200);
    assert.ok(paid.headers.get('PAYMENT-RESPONSE'));

    const reused = await fetch(base + '/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'PAYMENT-SIGNATURE': sig },
      body: pdfBytes('lab_metrics_noisy.pdf'),
    });
    assert.equal(reused.status, 402, 'Reused x402 sandbox nonce must be rejected');
  });
});

test('CLI client completes discover, preview, work rail, and x402 sandbox', async () => {
  await withServer(async base => {
    const cli = new URL('../bin/table-rescue-agent.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const pdf = samplePath('quarterly_report_multipage.pdf').pathname.replace(/^\/([A-Za-z]:)/, '$1');

    const d = JSON.parse((await execFileAsync(process.execPath, [cli, 'discover', '--url', base])).stdout);
    assert.equal(d.name, 'table-rescue');

    const p = JSON.parse((await execFileAsync(process.execPath, [cli, 'preview', pdf, '--url', base])).stdout);
    assert.equal(p.page_count, 3);

    const w = JSON.parse((await execFileAsync(process.execPath, [cli, 'rescue-via-work', pdf, '--url', base, '--owner-id', 'cli-owner'])).stdout);
    assert.equal(w.rail, 'work-for-access');
    assert.deepEqual(w.result.tables[0].merged_from_pages, [1, 2, 3]);

    const x = JSON.parse((await execFileAsync(process.execPath, [cli, 'rescue-via-x402-sandbox', pdf, '--url', base])).stdout);
    assert.equal(x.rail, 'x402-sandbox');
    assert.equal(x.payment_response.success, true);
  });
});
