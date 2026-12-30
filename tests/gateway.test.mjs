import { request } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { createAuth, fromBase64 } from '../src/auth.mjs';
import { createPayments } from '../src/x402.mjs';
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
    await fn(base, server);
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
      assert.ok(!/\b[A-Za-z]:[\\/]/i.test(text), `${p} leaked local path`);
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

test('concurrent HTTP redemption admits only one voucher and the issued credits', async () => {
  await withServer(async base => {
    const post = (path, headers, body) => fetch(base + '/v1/' + path, { method: 'POST', headers, body });
    const path = 'rescue';
    const body = pdfBytes('poisoned_invoice.pdf');
    const request = async headers => {
      const res = await post(path, { 'content-type': 'application/pdf', ...headers }, body);
      await res.json();
      return res.status;
    };
    const proof = sandboxSignature(await (await post(path)).json());
    const voucher = { 'payment-signature': proof };
    assert.deepEqual((await Promise.all([request(voucher), request(voucher)])).sort(), [200, 402]);
    const bad = makeConsent('test', { expires_at: '2099-02-31T12:00:00Z' });
    assert.equal((await post('work/challenge', { 'x-owner-consent': bad })).status, 403);
    const ch = await (await post('work/challenge', { 'x-owner-consent': makeConsent('test') })).json();
    const grant = await (await post('work/submit', {}, JSON.stringify(solveWork(ch)))).json();
    const headers = { 'x-access-receipt': grant.receipt };
    for (let i = 1; i < grant.credits; i++) assert.equal(await request(headers), 200);
    assert.deepEqual((await Promise.all([request(headers), request(headers)])).sort(), [200, 402]);
  });
});

test('CLI errors are nonzero, local and path-free', async () => {
  const cli = new URL('../bin/table-rescue-agent.mjs', import.meta.url);
  for (const args of [[], ['discover', 'extra'], ['discover', '--url', 'https://invalid.invalid'],
    ['discover', '--url', 'file:///'], ['discover', '--owner-id', 'a b'], ['bad'], ['preview', 'missing.pdf'], ['preview', 'package.json']]) {
    await assert.rejects(execFileAsync(process.execPath, [fileURLToPath(cli), ...args]), err =>
      err.code === 1 && !err.stdout && !!err.stderr && !err.stderr.includes(process.cwd()));
  }
});

test('CLI rejects a PDF over 5 MiB before transport', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pdf-test-'));
  const path = join(dir, 'oversize.pdf');
  try {
    writeFileSync(path, Buffer.alloc(5242881));
    await assert.rejects(execFileAsync(process.execPath, ['bin/table-rescue-agent.mjs', 'preview', path]),
      err => err.code === 1 && /5 MiB/.test(err.stderr));
  } finally {
    unlinkSync(path);
    rmdirSync(dir);
  }
});

test('auth and sandbox expiry, quota, tamper and cross-process isolation', () => {
  let now = Date.now();
  const auth = createAuth(() => now);
  const consent = makeConsent('owner', { max_tasks_per_day: 1 });
  const job = auth.challenge(consent);
  assert.throws(() => auth.challenge(consent), /DailyQuota/);
  const { receipt } = auth.submit(solveWork(job));
  assert.equal(createAuth().valid(receipt), false);
  assert.equal(auth.valid(receipt + 'x'), false);
  const payments = createPayments(() => now);
  const offer = payments.required;
  const voucher = sandboxSignature(offer);
  assert.equal(createPayments().valid(voucher), false);
  assert.equal(payments.valid(voucher), true);
  const modified = fromBase64(voucher);
  modified.accepted.amount = '0';
  assert.equal(payments.valid(btoa(JSON.stringify(modified))), false);
  assert.equal(fromBase64(Buffer.from([34, 255, 34]).toString('base64')), undefined);
  now += 3600000;
  assert.equal(auth.spend(receipt), false);
  assert.equal(payments.redeem(voucher), false);
});

test('four pending uploads reserve slots before PDF buffering', async () => {
  await withServer(async (base, server) => {
    const url = base + '/v1/preview';
    const uploads = [];
    try {
      for (let i = 0; i < 4; i++) {
        const req = request(url, { method: 'POST', headers: { 'content-type': 'application/pdf' } });
        req.on('error', () => {});
        uploads.push(req);
        const received = once(server, 'request');
        req.write('%PDF-');
        await received;
      }
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/pdf' }, body: 'bad' });
      assert.equal(res.status, 503);
    } finally {
      for (const req of uploads) req.destroy();
    }
  });
});

test('one active extraction per signed nonce, with retry after cancellation', () => {
  const payments = createPayments();
  const proof = sandboxSignature(payments.required);
  const equivalent = btoa(JSON.stringify(fromBase64(proof), null, 2));
  const release = payments.reserve(proof);
  assert.equal(payments.reserve(equivalent), false);
  release();
  const retry = payments.reserve(equivalent);
  assert.ok(payments.redeem(equivalent));
  retry();
  assert.equal(payments.reserve(proof), false);
});
