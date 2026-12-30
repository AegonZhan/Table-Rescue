import { solveWork, sandboxSignature } from '/protocol.js';

const $ = id => document.getElementById(id);
let zh = false;
let currentPdf = null;
let currentName = 'quarterly_report_multipage.pdf';
let lastOffer = null;
let lastResult = null;
let activeReceipt = null;
let busy = false;
let lastStatusPair = null;
let lastModePair = null;
let lastReceiptPair = null;

const t = (en, cn) => (zh ? cn : en);

function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

function setStatus(pair, bad = false) {
  lastStatusPair = pair;
  $('status').textContent = t(...pair);
  $('status').classList.toggle('bad', bad);
}

function clearView(changeInput = false) {
  lastOffer = null;
  $('gatePanel').hidden = true;
  $('x402Offer').textContent = '';
  $('resultPanel').hidden = true;
  $('consent').checked = false;
  if (changeInput) activeReceipt = null;
  lastResult = lastModePair = lastReceiptPair = null;
  $('receiptPanel').hidden = true;
  $('grantBadge').textContent = '';
  $('receiptInfo').replaceChildren();
  $('tablesOut').replaceChildren();
  $('dlJson').disabled = $('dlCsv').disabled = true;
}

$('ownerId').oninput = () => {
  activeReceipt = null;
  $('consent').checked = false;
};

function setBusy(flag) {
  for (const node of document.querySelectorAll('[data-sample], #file, #ownerId, #consent')) node.disabled = flag;
  busy = flag;
  for (const id of ['btnPreview', 'btnRescue', 'btnWork', 'btnX402']) {
    $(id).disabled = flag || !currentPdf;
  }
}

function markActiveSample(name) {
  for (const btn of document.querySelectorAll('[data-sample]')) {
    btn.classList.toggle('active', btn.dataset.sample === name);
  }
}

async function loadPdf(name, file) {
  if (busy) return;
  setBusy(true);
  clearView(true);
  currentPdf = null;
  markActiveSample('');
  $('pdfMeta').textContent = '';
  setStatus(['Loading PDF…', '正在载入 PDF…']);
  try {
    if (file && file.size > 5 * 1024 * 1024) throw new Error('PDF > 5 MiB');
    const source = file || await fetch('/samples/' + encodeURIComponent(name));
    if (!file && !source.ok) throw new Error('SampleLoadFailed');
    const bytes = new Uint8Array(await source.arrayBuffer());
    if (String.fromCharCode(...bytes.subarray(0, 5)) !== '%PDF-') throw new Error('InvalidPDF');
    currentPdf = bytes;
    currentName = name;
    markActiveSample(file ? '' : name);
    $('pdfMeta').textContent = name + ' · ' + (bytes.length / 1024).toFixed(1) + ' KiB';
    setStatus(['Ready.', '已就绪。']);
  } catch (err) {
    setStatus(['Load failed: ' + err.message, '载入失败：' + err.message], true);
  } finally {
    setBusy(false);
  }
}

function renderResult(data, modePair, receiptPair) {
  lastResult = data;
  lastModePair = modePair;
  lastReceiptPair = receiptPair;
  $('receiptPanel').hidden = false;
  $('grantBadge').textContent = t(...modePair);
  $('dlJson').disabled = false;
  const kv = $('receiptInfo');
  kv.replaceChildren(
    el('span', `SHA-256: ${data.source_sha256.slice(0, 16)}…`),
    el('span', t(`Pages: ${data.page_count}`, `页数: ${data.page_count}`)),
    el('span', t(`Tables: ${data.table_count}`, `表数: ${data.table_count}`)),
    el('span', t(`Cross-page: ${data.cross_page ? 'yes' : 'no'}`, `跨页合并: ${data.cross_page ? '是' : '否'}`)),
    el('span', `data_only: ${String(data.data_only)}`)
  );
  if (receiptPair) kv.append(el('span', t(...receiptPair)));

  const inj = $('injectionBox');
  if (data.injection_signals?.length) {
    inj.hidden = false;
    inj.replaceChildren(
      el('strong', t(
        `Prompt-injection signals detected (${data.injection_signals.length}) — isolated as untrusted data: `,
        `检测到疑似提示词注入信号（${data.injection_signals.length} 条），已按纯数据隔离：`
      ))
    );
    const list = data.injection_signals
      .map(s => `p.${s.page} [${s.source}] "${s.pattern}"`)
      .join(' · ');
    inj.append(el('span', list));
  } else {
    inj.hidden = true;
  }

  const warn = $('warningBox');
  if (data.warnings?.length) {
    warn.hidden = false;
    warn.textContent = data.warnings.join(' | ');
  } else {
    warn.hidden = true;
  }

  const out = $('tablesOut');
  out.replaceChildren();
  if (!data.tables?.length) {
    out.append(el('p', t('No ruled tables detected.', '未检测到规则表格。'), 'note'));
  } else {
    data.tables.forEach((tbl, idx) => {
      const card = el('div', '', 'table-card');
      const head = el('div', '', 'table-head');
      head.append(
        el('span', t(`Table #${idx + 1}`, `表格 #${idx + 1}`)),
        el('span', t(
          `Pages: [${tbl.merged_from_pages.join(', ')}] · ${tbl.rows.length} rows`,
          `来源页: [${tbl.merged_from_pages.join(', ')}] · ${tbl.rows.length} 行`
        ))
      );
      card.append(head);

      const wrap = el('div', '', 'table-wrap');
      const table = el('table');
      const thead = el('thead');
      const htr = el('tr');
      htr.append(el('th', t('Page', '页码')));
      for (const h of tbl.header) htr.append(el('th', h));
      thead.append(htr);

      const tbody = el('tbody');
      for (const row of tbl.rows) {
        const tr = el('tr');
        tr.append(el('td', 'p.' + row.page, 'page'));
        for (const cell of row.cells) tr.append(el('td', cell));
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      card.append(wrap);
      out.append(card);
    });
  }

  $('dlCsv').disabled = !data.csv;
  $('resultPanel').hidden = false;
}

async function runPreview() {
  if (!currentPdf || busy) return;
  clearView();
  setBusy(true);
  setStatus(['Running free preview…', '正在免费预览…']);
  try {
    const res = await fetch('/v1/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: currentPdf,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    renderResult(
      data,
      ['FREE PREVIEW', '免费预览'],
      [`Est. full: ${data.estimated_full_bytes} B`, `预计全文: ${data.estimated_full_bytes} B`]
    );
    setStatus(['Preview complete (free).', '免费预览完成。']);
  } catch (err) {
    setStatus(['Preview error: ' + err.message, '预览失败：' + err.message], true);
  } finally {
    setBusy(false);
  }
}

async function runRescue(headers = {}, label = null) {
  if (!currentPdf || busy) return;
  clearView();
  setBusy(true);
  setStatus(['Requesting full rescue…', '正在请求全文救援…']);
  try {
    const res = await fetch('/v1/rescue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', ...headers },
      body: currentPdf,
    });
    const data = await res.json();
    if (res.status === 402) {
      activeReceipt = null;
      lastOffer = JSON.parse(atob(res.headers.get('PAYMENT-REQUIRED')));
      $('x402Offer').textContent = JSON.stringify({
        x402Version: lastOffer.x402Version,
        mode: lastOffer.mode,
        accepts: lastOffer.accepts,
      }, null, 2);
      $('gatePanel').hidden = false;
      setStatus(['HTTP 402 Payment Required — choose Rail A or Rail B below.', '返回 HTTP 402：请在下方选择轨 A 或轨 B 通行证。'], true);
      return;
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    const payResp = res.headers.get('PAYMENT-RESPONSE');
    const extraPair = payResp
      ? ['x402 sandbox settled (0 real funds)', 'x402 沙盒已回执（零真钱）']
      : (label ?? ['Session receipt', '本次会话凭证']);
    renderResult(data, ['FULL RESCUE', '完整救援'], extraPair);
    $('gatePanel').hidden = true;
    setStatus(['Full rescue unlocked!', '全文救援已解锁！']);
  } catch (err) {
    setStatus(['Rescue error: ' + err.message, '救援失败：' + err.message], true);
  } finally {
    setBusy(false);
  }
}

async function runWorkRail() {
  if (!currentPdf || busy) return;
  if (!$('consent').checked) {
    setStatus(['Check owner consent first (no silent compute use).', '请先勾选主人授权（禁止未经授权使用算力）。'], true);
    return;
  }
  $('consent').checked = false;
  const ownerId = $('ownerId').value.trim() || 'demo-owner';
  const consent = {
    owner_id: ownerId,
    scope: 'public-data-cleaning',
    max_tasks_per_day: 10,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  };
  setBusy(true);
  setStatus(['Requesting microtask challenge…', '正在领取合规微任务…']);
  try {
    const chRes = await fetch('/v1/work/challenge', {
      method: 'POST',
      headers: { 'X-Owner-Consent': JSON.stringify(consent) },
    });
    const challenge = await chRes.json();
    if (!chRes.ok) throw new Error(challenge.error || `HTTP ${chRes.status}`);

    const answer = solveWork(challenge);
    const subRes = await fetch('/v1/work/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(answer),
    });
    const grant = await subRes.json();
    if (!subRes.ok) throw new Error(grant.error || `HTTP ${subRes.status}`);

    activeReceipt = grant.receipt;
    setBusy(false);
    await runRescue(
      { 'X-Access-Receipt': activeReceipt },
      [`Granted ${grant.credits} credits · rep ${grant.reputation}`, `已签发 ${grant.credits} 额度 · 信誉 ${grant.reputation}`]
    );
  } catch (err) {
    setStatus(['Work rail error: ' + err.message, '微任务通道失败：' + err.message], true);
    setBusy(false);
  }
}

async function runX402Rail() {
  if (!lastOffer) {
    setStatus(['Trigger HTTP 402 first.', '请先请求全文触发 HTTP 402。'], true);
    return;
  }
  const sig = sandboxSignature(lastOffer);
  await runRescue({ 'PAYMENT-SIGNATURE': sig });
}

function safeStem(name) {
  const stem = name.normalize('NFKC').replace(/\.pdf$/i, '').replace(/[^\p{L}\p{N}_-]+/gu, '_');
  return !stem || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? 'table' : Array.from(stem).slice(0, 48).join('');
}

function downloadFile(content, filename, mime) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([content], { type: mime + ';charset=utf-8' }));
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1500);
}

$('btnPreview').onclick = runPreview;
$('btnRescue').onclick = () => runRescue(activeReceipt ? { 'X-Access-Receipt': activeReceipt } : {});
$('btnWork').onclick = runWorkRail;
$('btnX402').onclick = runX402Rail;
$('dlJson').onclick = () => lastResult && downloadFile(JSON.stringify(lastResult, null, 2), safeStem(currentName) + '.rescue.json', 'application/json');
$('dlCsv').onclick = () => lastResult?.csv && downloadFile(lastResult.csv, safeStem(currentName) + '.csv', 'text/csv');

for (const btn of document.querySelectorAll('[data-sample]')) {
  btn.onclick = () => loadPdf(btn.dataset.sample);
}

$('file').onchange = e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) loadPdf(file.name, file);
};

$('lang').onclick = () => {
  zh = !zh;
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  for (const node of document.querySelectorAll('[data-zh]')) {
    node.dataset.en ??= node.textContent;
    node.textContent = t(node.dataset.en, node.dataset.zh);
  }
  if (lastResult) {
    renderResult(lastResult, lastModePair, lastReceiptPair);
  }
  if (lastStatusPair) {
    $('status').textContent = t(...lastStatusPair);
  }
};

loadPdf('quarterly_report_multipage.pdf');
