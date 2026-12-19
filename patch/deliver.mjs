/* One script: builds the approved statements pack for a paid order and delivers it.
 *
 *   node packgen/deliver.mjs --order <order-id>    build one order (dispatch)
 *   node packgen/deliver.mjs --sweep               build every order waiting for a pack (schedule)
 *   node packgen/deliver.mjs --order <id> --dry-run  build locally, upload nothing
 *   node packgen/deliver.mjs --file <tb.xlsx> [--out <pack.pdf>]   local build, no database
 *
 * Mappings: account_mappings rows for the order's company are loaded first and handed to the engine
 * through window.FS_HOST (the engine's own contract), so a file the client already mapped in the tool
 * comes out clean here too. Decisions the engine hands back through saveMapping are written back.
 *
 * How it works: downloads the client's trial balance, drives the approved engine
 * (tools/statements/app.html, fetched from the live site by the workflow) in headless Chrome and
 * prints with Chrome's own print engine, so the PDF is the same DOM, the same print CSS and the same
 * Cairo font as the approved layout. The engine is never edited or copied into this repo.
 *
 * What happens to an order
 *   clean    PDF uploaded, packs row final, order delivered. Nobody is asked anything.
 *   flagged  PDF stored as a draft and the order goes to needs_review: the client sees what the
 *            engine was unsure about on their own order page and chooses to fix the file or to
 *            continue with it. Continuing flips the draft to final through the database, no rebuild.
 *   blocked  the engine refused to build (unmapped accounts with a balance): no PDF, the order goes
 *            to blocked with the reasons shown to the client. Two ways forward: the client fixes the
 *            file and re-uploads it, or the client maps those rows in the tool. A mapped row is
 *            written to account_mappings, and this script seeds those mappings into the engine
 *            (window.FS_HOST, before its scripts parse) so the same file builds clean next time.
 *
 * Logs: this process holds the service_role key in its environment, so its output stays clean. It
 * prints one line: outcomes, a short hash of each order id, counts and error codes. Account names,
 * file names, storage paths, customer emails, document contents and the key never reach stdout, so
 * they never reach a workflow log. The detail the client needs goes into packs.summary.client_review,
 * which the client and the owner can read and nobody else.
 */
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ENGINE = process.env.ENGINE_PATH || 'engine/app.html';
const URL_ = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
const VERBOSE = process.env.PACKGEN_VERBOSE === '1';
const args = process.argv.slice(2);
const argOf = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const orderArg = argOf('--order');
const fileArg = argOf('--file');
const outArg = argOf('--out');
const dryRun = args.includes('--dry-run');
const sweep = args.includes('--sweep');
const decArg = (() => { const i = args.indexOf('--decisions'); return i > -1 ? args[i + 1] : null; })();

const H = { apikey: KEY, Authorization: 'Bearer ' + KEY };
const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
const hash = (v) => crypto.createHash('sha256').update(String(v || 'local')).digest('hex').slice(0, 10);

function redact(value) {
  let t = String(value == null ? '' : value);
  if (KEY) t = t.split(KEY).join('***');
  t = t.replace(/eyJ[A-Za-z0-9._-]{20,}/g, '***');
  t = t.replace(/\b[A-Za-z0-9_-]{40,}\b/g, '***');
  t = t.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '***');
  return t;
}

class StepError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status || null; }
}

async function api(p, opt = {}) {
  const headers = { ...H, ...(opt.headers || {}) };
  if (opt.json !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(URL_ + p, { method: opt.method || 'GET', headers, body: opt.json !== undefined ? JSON.stringify(opt.json) : opt.body });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

/* ---------------- the engine ---------------- */

function chromePath() {
  const fsx = require('node:fs');
  const cands = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
  for (const c of cands) { try { if (fsx.existsSync(c)) return c; } catch (e) {} }
  return cands[0];
}

/* one place that turns the engine's review screen and gate findings into the verdict */
function buildGate(review, findings, banner) {
  const num = (label) => { const k = review.kpis.find(x => x.label.indexOf(label) > -1); return k ? k.n : null; };
  const unmappedNonZero = review.rows.filter(r => !r.mapped && !/^[\s(]*0([.,]0+)?[\s)]*$/.test(r.value));
  const hard = findings.filter(f => f.severity === 'block' || f.severity === 'warn');
  // الموانع نوعين: عيب في الملف نفسه (مش قرار) وقرار العميل
  const DECISION_IDS = ['no_equity', 'nature', 'cf_prior', 'unmapped'];
  const blockers = findings.filter(f => f.severity === 'block').map(f => ({
    id: f.id || '', title: f.title || '', amount: f.amount || '', body: f.body || '',
    kind: DECISION_IDS.indexOf(f.id) >= 0 ? 'decide' : 'fix'
  }));
  // فرق المطابقة بعد البنود مش بيطلع كبطاقة، بيطلع في شريط الحالة — بناخده منه
  if (banner && /فرق مطابقة مش صفر/.test(banner)) {
    const m = banner.match(/فرق مطابقة مش صفر[^<]*/);
    blockers.push({ id: 'mismatch', title: (m ? m[0] : 'فرق مطابقة مش صفر').trim(), amount: '', body: '', kind: 'fix' });
  }
  const reasons = [];
  if (unmappedNonZero.length) reasons.push('حسابات غير مربوطة برصيد: ' + unmappedNonZero.map(r => r.name).join(' · '));
  if (num('محتاج') > 0) reasons.push('حسابات محتاجة قرار الربط: ' + num('محتاج'));
  for (const f of hard) reasons.push((f.severity === 'block' ? 'مانع: ' : 'تحذير: ') + f.title);
  // عدد القرارات اللي العميل لازم ياخدها فعلًا = الموانع + الحسابات اللي برصيد ومن غير ربط
  const needCount = blockers.filter(b => b.kind === 'decide').length + unmappedNonZero.length;
  return {
    clean: reasons.length === 0,
    total: num('حساب في الميزان'),
    auto: num('اتربط أوتوماتيك'),
    need: needCount,
    blockers,
    value_columns: num('عمود أرصدة'),
    unmapped_non_zero: unmappedNonZero.map(r => ({ name: r.name, value: r.value })),
    findings,
    reasons,
    decisions_needed: review.rows.map(r => ({ name: r.name, value: r.value, confidence: r.confidence, reason: r.reason, mapped: r.mapped, mappedTo: r.mappedTo }))
  };
}

/* the part the client reads on their order page: which lines the engine was unsure about */
function buildClientReview(gate) {
  const items = [];
  const seen = new Set();
  const hasTbImbalance = (gate.blockers || []).some(b => /الميزان غير متوازن/.test(b.title || ''));
  for (const b of (gate.blockers || [])) {
    // الفرق الواحد بيتقال مرة واحدة: فرق الميزان هو السبب، والباقي نتيجة له
    if (hasTbImbalance && /(مش متزنة بعد البنود|فرق مطابقة مش صفر)/.test(b.title || '')) continue;
    items.push({ kind: 'blocker', fix: b.kind === 'fix', name: b.title, value: b.amount || null, detail: b.body || '' });
  }
  for (const r of gate.unmapped_non_zero) {
    seen.add(r.name);
    items.push({ kind: 'unmapped', name: r.name, value: r.value });
  }
  for (const d of gate.decisions_needed || []) {
    if (seen.has(d.name)) continue;
    // the engine's own "needs your decision" set: confidence منخفض or بدون
    if (d.confidence !== 'منخفض' && d.confidence !== 'بدون') continue;
    if (/^[\s(]*0([.,]0+)?[\s)]*$/.test(d.value || '')) continue;
    seen.add(d.name);
    items.push({ kind: 'unsure', name: d.name, value: d.value, to: (d.mappedTo || '').replace(/^\s*\d+\s*[—\-–]\s*/, '') || null });
  }
  for (const f of gate.findings || []) {
    if (f.severity !== 'warn') continue;
    items.push({ kind: 'warning', name: f.title, value: f.amount || null });
  }
  return {
    blocked: !!gate.blocked,
    items: items.slice(0, 40),
    counts: {
      total: gate.total, auto: gate.auto, flagged: items.length,
      need: items.filter(i => i.kind === 'blocker' ? !i.fix : i.kind !== 'warning').length,
      fix: items.filter(i => i.kind === 'blocker' && i.fix).length
    }
  };
}

async function generatePack(inFile, outFile, mappings, companyId, gateDecisionsIn) {
  const browser = await puppeteer.launch({
    executablePath: chromePath(),
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none']
  });
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('dialog', async d => { errors.push('dialog: ' + d.message()); await d.dismiss(); });
    await page.evaluateOnNewDocument(() => { window.print = () => {}; });
    // قرارات الربط اللي العميل عملها في الأداة محفوظة على السيرفر في account_mappings.
    // المحرك بياخدها من جسر window.FS_HOST اللي لازم يتزرع قبل ما سكريبتات الصفحة تتقرا،
    // وبنحطها كمان في القاموس في localStorage كاحتياطي لأي نسخة محرك بتقرا القاموس بس.
    const set = {
      version: 1,
      company_id: companyId || null,
      updated_at: new Date().toISOString(),
      mappings: Object.keys(mappings || {})
        .filter(k => mappings[k])
        .map(k => ({ account_name: k, chart_code: mappings[k], decided_by: 'client_review' }))
    };
    const seeded = set.mappings.length;
    await page.evaluateOnNewDocument((payload) => {
      const S = payload.set;
      window.__qwDecisions = [];
      window.FS_HOST = {
        companyId: payload.companyId || null,
        loadMappings: function () { return Promise.resolve(S); },
        saveMapping: function (row) { try { window.__qwDecisions.push(row); } catch (e) {} return Promise.resolve({ ok: true }); },
        // قرارات بوابة الجودة اللي العميل خدها بنفسه في الأداة — بنعيدها زي ما هي، ومفيش قرار بنعمله إحنا
        loadDecisions: function () { return payload.gateDecisions || {}; },
        saveDecisions: function (d) { try { window.__qwGateDecisions = d; } catch (e) {} return Promise.resolve({ ok: true }); }
      };
      try {
        const flat = {};
        (S.mappings || []).forEach(m => { if (m.account_name && m.chart_code) flat[m.account_name] = m.chart_code; });
        if (Object.keys(flat).length) {
          const raw = JSON.stringify(flat);
          localStorage.setItem('fs.learned.v1', raw);
          if (payload.companyId) localStorage.setItem('fs.learned.v1:' + payload.companyId, raw);
          // توافق مع نسخة المحرك اللي بتقرا قواعد العميل
          localStorage.setItem('fs.clients.v1', JSON.stringify([{
            id: 'server-mappings', name: 'server', rules: flat, count: Object.keys(flat).length,
            createdAt: Date.now(), updatedAt: Date.now()
          }]));
        }
      } catch (e) {}
    }, { companyId: companyId || null, set, gateDecisions: gateDecisionsIn || {} });

    await page.goto('file://' + path.resolve(ENGINE), { waitUntil: 'load' });
    await page.waitForSelector('#file', { state: 'attached' });

    const input = await page.$('#file');
    await input.uploadFile(inFile);
    await page.waitForFunction(() => {
      const s = document.querySelector('#screen-2');
      return s && s.classList.contains('active');
    }, { timeout: 60000 });

    const review = await page.evaluate(() => {
      const kpis = [...document.querySelectorAll('#rev-summary .kpi')].map(k => ({
        n: parseInt((k.querySelector('b') || {}).textContent || '0', 10),
        label: ((k.querySelector('span') || {}).textContent || '').trim()
      }));
      const rows = [...document.querySelectorAll('#rev-body tr[data-row]')].map(tr => {
        const td = tr.querySelectorAll('td');
        const sel = tr.querySelector('select.coa');
        return {
          name: ((td[1] || {}).innerText || '').trim(),
          value: ((td[2] || {}).innerText || '').trim(),
          confidence: ((td[3] || {}).innerText || '').trim(),
          reason: ((td[4] || {}).innerText || '').trim(),
          mapped: !!(sel && sel.value),
          mappedTo: (sel && sel.value && sel.options[sel.selectedIndex]) ? sel.options[sel.selectedIndex].text.trim() : null
        };
      });
      return { kpis, rows };
    });

    await page.click('#btn-gate');
    await new Promise(r => setTimeout(r, 500));
    const banner = await page.evaluate(() => {
      const el = document.querySelector('#gate-status');
      return el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '';
    });
    const findings = await page.evaluate(() => [...document.querySelectorAll('#gate-list .finding')].map(el => ({
      severity: ['block', 'warn', 'info'].find(c => el.classList.contains(c)) || 'unknown',
      id: ((el.querySelector('input[type=radio]') || {}).name || '').replace(/^dec-/, ''),
      title: ((el.querySelector('h3') || {}).innerText || '').trim(),
      amount: ((el.querySelector('.amt') || {}).innerText || '').trim(),
      body: ((el.querySelector('p') || {}).innerText || '').trim()
    })));

    await page.click('#btn-gen');
    let built = true;
    try {
      await page.waitForFunction(() => {
        const s = document.querySelector('#screen-4');
        return s && s.classList.contains('active');
      }, { timeout: 20000 });
    } catch (e) { built = false; }
    await new Promise(r => setTimeout(r, 500));

    const gate = buildGate(review, findings, banner);
    if (!built) return { pages: 0, bytes: 0, blocked: true, seeded, decisions: [], gate: { ...gate, clean: false, blocked: true }, errors };

    await page.click('#btn-pdf');
    await new Promise(r => setTimeout(r, 1200));
    const pages = await page.evaluate(() => document.querySelectorAll('#pack-root .pg').length);
    if (!pages) throw new Error('pack built zero pages');

    const decisions = await page.evaluate(() => window.__qwDecisions || []);

    // غلاف الحزمة: تصحيحين في الطباعة بس، من غير أي لمس لملف المحرك.
    // 1) «مُعدّة» فيها دمّة وشدّة، وطباعة كروم بتفصل الميم عن باقي الكلمة فالكلمة بتتقري غلط.
    //    بنستبدل السطر بصياغة من غير تشكيل، ونفس الحكاية في سطر الإخلاء تحت.
    // 2) بلوك الأرقام كان شبكة عمودين بمسافة بين الليبل والرقم على عرض نص الصفحة،
    //    فآخر رقم كان بيتقري كأنه سايب. بنخلي كل ليبل ورقمه في بلوك واحد متلاصق.
    await page.evaluate(() => {
      const root = document.querySelector('#pack-root');
      if (!root) return;
      const note = root.querySelector('.cov-note');
      if (note) note.textContent = 'مستخرجة من ميزان المراجعة المقدم من المنشأة — أربع قوائم مع الإيضاحات';
      const disc = root.querySelector('.cov-disc');
      if (disc) disc.textContent = 'تم إعداد هذه القوائم آليًا من ميزان المراجعة المقدم، وتخضع لمراجعة المحاسب المسؤول قبل الإصدار.';
      root.querySelectorAll('.cov-meta').forEach(meta => {
        meta.style.display = 'flex';
        meta.style.flexWrap = 'wrap';
        meta.style.justifyContent = 'flex-start';
        meta.style.gap = '2mm 12mm';
        [...meta.children].forEach(cell => {
          cell.style.justifyContent = 'flex-start';
          cell.style.gap = '2mm';
        });
      });
    });

    const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true, format: 'A4', margin: { top: 0, right: 0, bottom: 0, left: 0 } });
    fs.writeFileSync(outFile, pdf);

    return { pages, bytes: pdf.length, seeded, decisions, gate: { ...gate, blocked: false }, errors };
  } finally {
    await browser.close();
  }
}

/* ---------------- one order ---------------- */

async function deliverOrder(orderId) {
  const log = { run: hash(orderId), outcome: null, pages: null, version: null, gate: null, error: null };
  let tmpIn = null, tmpOut = null;
  try {
    const o = await api(`/rest/v1/orders?id=eq.${orderId}&select=id,status,company_id,client_id,pack_state`);
    const order = (o.json || [])[0];
    if (!order) throw new StepError('order_not_found', o.status);
    if (order.status !== 'paid') throw new StepError('order_not_paid', null);

    const tb = await api(`/rest/v1/trial_balances?company_id=eq.${order.company_id}&select=id,file_name,file_path&order=uploaded_at.desc&limit=1`);
    const row = (tb.json || [])[0];
    if (!row || !row.file_path) throw new StepError('no_trial_balance', tb.status);

    // خرائط الحسابات اللي اتحفظت للشركة (قرارات العميل من شاشة المراجعة)
    // قرارات بوابة الجودة اللي العميل خدها بنفسه من الأداة (بتتكتب على packs.summary.decisions)
    let clientDecisions = {};
    const decisionRows = {};
    {
      const pk = await api(`/rest/v1/packs?company_id=eq.${order.company_id}&select=summary&order=version.desc&limit=1`);
      const sum = ((pk.json || [])[0] || {}).summary || {};
      if (sum && sum.decisions && typeof sum.decisions === 'object') clientDecisions = sum.decisions;
    }
    const mp = await api(`/rest/v1/account_mappings?company_id=eq.${order.company_id}&select=source_name,account_key,standard_key`);
    const mappings = {};
    for (const m of (mp.json || [])) {
      if (!m || !m.standard_key) continue;
      const nm = m.source_name || m.account_key;
      // قرارات بوابة الجودة بتوصل كصفوف محفوظة بمفتاح __gate__ — مش حسابات، مش بتتحقن في القاموس
      if (nm && nm.indexOf('__gate__') === 0) { decisionRows[nm.slice(8)] = m.standard_key; continue; }
      if (nm) mappings[nm] = m.standard_key;
    }
    if (Object.keys(decisionRows).length) clientDecisions = { ...decisionRows, ...clientDecisions };
    if (order.pack_state === 'blocked' && !Object.keys(clientDecisions).length) {
      return { ...log, skipped: 'no_client_decisions' };
    }

    const dl = await fetch(`${URL_}/storage/v1/object/trial-balances/${enc(row.file_path)}`, { headers: H });
    if (!dl.ok) throw new StepError('trial_balance_download_failed', dl.status);
    const ext = path.extname(row.file_name || '.xlsx').slice(0, 8) || '.xlsx';
    tmpIn = path.join(os.tmpdir(), 'tb-' + log.run + ext);
    fs.writeFileSync(tmpIn, Buffer.from(await dl.arrayBuffer()));

    tmpOut = path.join(os.tmpdir(), 'pack-' + log.run + '.pdf');
    const gen = await generatePack(tmpIn, tmpOut, mappings, order.company_id, clientDecisions);
    const gate = gen.gate;
    const clientReview = buildClientReview(gate);
    log.pages = gen.pages;
    log.gate = { clean: gate.clean, blocked: !!gen.blocked, need: gate.need, total: gate.total, mapped_seeded: gen.seeded || 0 };

    const prev = await api(`/rest/v1/packs?company_id=eq.${order.company_id}&select=version&order=version.desc&limit=1`);
    const version = ((prev.json || [])[0]?.version || 0) + 1;
    log.version = version;

    const outcome = gen.blocked ? 'blocked' : (gate.clean ? 'delivered' : 'flagged');
    log.outcome = outcome;

    if (dryRun) {
      log.dry_run = true;
      if (VERBOSE) console.error(redact(JSON.stringify({ reasons: gate.reasons }, null, 1)));
      return log;
    }

    // قرارات المحرك نفسه (saveMapping) بترجع للشركة، عشان المرة الجاية تبقى جاهزة
    let savedBack = 0;
    for (const d of (gen.decisions || [])) {
      const name = d && (d.account_name || d.account_key);
      const code = d && d.chart_code;
      if (!name || !code) continue;
      const up = await api('/rest/v1/account_mappings?on_conflict=company_id,account_key', {
        method: 'POST',
        json: [{
          company_id: order.company_id,
          source_name: d.account_name || name,
          account_key: d.account_key || name,
          account_code: d.account_code || null,
          standard_key: String(code),
          source: d.decided_by === 'client_learn' ? 'client_learn' : 'client_review',
          confidence: 1,
          updated_at: new Date().toISOString()
        }],
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }
      });
      if (up.status < 300) savedBack++;
    }
    log.decisions_saved = savedBack;

    let storagePath = null;
    if (!gen.blocked) {
      storagePath = `companies/${order.company_id}/${Date.now()}-pack-v${version}.pdf`;
      const up = await fetch(`${URL_}/storage/v1/object/packs/${enc(storagePath)}`, {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/pdf', 'x-upsert': 'false' },
        body: fs.readFileSync(tmpOut)
      });
      if (!up.ok) throw new StepError('pack_upload_failed', up.status);
    }

    /* the client-readable review lives in the packs row; the log never sees it */
    const ins = await api('/rest/v1/packs', {
      method: 'POST',
      json: {
        company_id: order.company_id,
        trial_balance_id: row.id || null,
        storage_path: storagePath,
        status: outcome === 'delivered' ? 'final' : 'draft',
        version,
        summary: {
          gate: {
            clean: gate.clean, blocked: !!gen.blocked, need: gate.need, total: gate.total,
            reasons: gate.reasons,
            findings: (gate.findings || []).map(f => ({ severity: f.severity, title: f.title }))
          },
          decisions: clientDecisions,
          client_review: clientReview
        }
      },
      headers: { Prefer: 'return=representation' }
    });
    if (ins.status >= 300) throw new StepError('packs_insert_failed', ins.status);

    if (outcome === 'delivered') {
      const upd = await api(`/rest/v1/orders?id=eq.${orderId}`, { method: 'PATCH', json: { status: 'delivered', pack_state: null, updated_at: new Date().toISOString() }, headers: { Prefer: 'return=representation' } });
      if (upd.status >= 300) throw new StepError('order_update_failed', upd.status);
    } else {
      const upd = await api(`/rest/v1/orders?id=eq.${orderId}`, { method: 'PATCH', json: { pack_state: outcome === 'blocked' ? 'blocked' : 'needs_review', updated_at: new Date().toISOString() }, headers: { Prefer: 'return=representation' } });
      if (upd.status >= 300) throw new StepError('order_update_failed', upd.status);
    }
  } catch (e) {
    log.error = e instanceof StepError ? e.code + (e.status ? ':' + e.status : '') : 'unexpected_error';
    if (VERBOSE) console.error(redact(e && e.stack ? e.stack : e));
  } finally {
    for (const f of [tmpIn, tmpOut]) { try { if (f) fs.unlinkSync(f); } catch (err) {} }
  }
  return log;
}

/* ---------------- modes ---------------- */

if (!URL_ || !KEY) {
  if (!fileArg) { console.error('missing SUPABASE_URL / SUPABASE_SERVICE_KEY (service_role stays server-side)'); process.exit(2); }
}

if (fileArg) {
  const run = hash(fileArg);
  const out = outArg || path.join(os.tmpdir(), 'pack-' + run + '.pdf');
  const log = { run, outcome: null, pages: null, gate: null, error: null };
  try {
    const gen = await generatePack(fileArg, out, {}, null, decArg ? JSON.parse(fs.readFileSync(decArg, 'utf8')) : {});
    log.pages = gen.pages;
    log.outcome = gen.blocked ? 'blocked' : (gen.gate.clean ? 'clean' : 'flagged');
    log.gate = { clean: gen.gate.clean, blocked: !!gen.blocked, need: gen.gate.need, total: gen.gate.total };
    if (outArg && fs.existsSync(out)) log.written = outArg;
    if (process.env.REVIEW_JSON) { try { fs.writeFileSync(process.env.REVIEW_JSON, JSON.stringify(buildClientReview(gen.gate), null, 1)); } catch (e) {} }
    if (VERBOSE) console.error(redact(JSON.stringify({ review: buildClientReview(gen.gate), errors: gen.errors }, null, 1)));
  } catch (e) {
    log.error = 'unexpected_error';
    if (VERBOSE) console.error(redact(e && e.stack ? e.stack : e));
  }
  console.log(JSON.stringify(log));
  process.exit(log.error ? 1 : 0);
} else if (sweep) {
  const pending = await api('/rest/v1/orders?status=eq.paid&or=(pack_state.eq.pending,and(pack_state.eq.blocked,updated_at.lt.' + new Date(Date.now() - 30000).toISOString() + '))&select=id,pack_state&order=updated_at.asc&limit=3');
  if (pending.status >= 300) {
    console.log(JSON.stringify({ sweep: true, error: 'pending_query_failed:' + pending.status }));
    process.exit(1);
  }
  const ids = (pending.json || []).map(o => o.id);
  const results = [];
  for (const id of ids) results.push(await deliverOrder(id));
  console.log(JSON.stringify({ sweep: true, picked: ids.length, results }));
} else {
  if (!orderArg) { console.error('use --order <order-id>, --sweep, or --file <trial-balance>'); process.exit(2); }
  const log = await deliverOrder(orderArg);
  console.log(JSON.stringify(log));
  if (log.error) process.exit(1);
}

