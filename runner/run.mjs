// GitHub Actions에서 실행: DART를 읽어 store/에 쌓고, site/에 정적 페이지와 JSON 자료를 만듭니다.
import vm from 'node:vm';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import * as G from './shim.mjs';
import { searchStep, exportSearch } from './search.mjs';
import { breadthStep, exportBreadth } from './breadth.mjs';
import { sectorStep, supplyStep, periodStep, exportSector } from './sector.mjs';
import { flowStep, exportFlow } from './flow.mjs';
import { disStep, newsStep, exportExtras } from './extras.mjs';
import { autoLines } from './bizauto.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const SITE = process.env.SITE_DIR || path.join(ROOT, 'site');
const BUDGET_MIN = Number(process.env.BUDGET_MIN || 25);
const JOB_MIN = Number(process.env.JOB_MIN || 52); // 이 실행 전체에 쓰는 시간(워크플로 제한 60분 안)
const T0 = Date.now();

export function loadApp() {
  const ctx = vm.createContext({
    console, JSON, Date, Math, Number, String, Object, Array, RegExp, Error, isNaN, encodeURIComponent,
    UrlFetchApp: G.UrlFetchApp, Utilities: G.Utilities, SpreadsheetApp: G.SpreadsheetApp,
    PropertiesService: G.PropertiesService, CacheService: G.CacheService, LockService: G.LockService,
    Logger: G.Logger, HtmlService: {}, ScriptApp: { getProjectTriggers: () => [] }
  });
  vm.runInContext(readFileSync(path.join(ROOT, 'app', 'Code.gs'), 'utf8'), ctx, { filename: 'Code.gs' });
  // 사용자가 검증 화면에서 고른 값(저장소 fix/fix.json)
  try {
    const raw = readFileSync(path.join(ROOT, 'fix', 'fix.json'), 'utf8'), j = JSON.parse(raw);
    ctx.FIX = j.fix || {};
    ctx.DUP = j.dup || {}; // 중복 확인 화면에서 고른 '같은 거래/다른 거래'
    ctx.FIXH = createHash('sha1').update(JSON.stringify(ctx.FIX) + (Object.keys(ctx.DUP).length ? JSON.stringify(ctx.DUP) : '')).digest('hex').slice(0, 12);
  } catch (e) { ctx.FIX = {}; ctx.DUP = {}; ctx.FIXH = ''; }
  return ctx;
}

// 사용자가 고친 공시는 원문을 store/fixcases 에 받아 두고, 앱 해석이 고른 값과 맞는지 봅니다.
// 한 번 맞은 사례(pinned)는 회귀 테스트가 매번 다시 확인합니다(runner/regress.mjs store/fixcases).
const KNAME = { own: '임원ㆍ주요주주특정증권등소유상황보고서', big: '주식등의대량보유상황보고서', mx: '최대주주등소유주식변동신고서', plan: '임원ㆍ주요주주 특정증권등 거래계획보고서' };
export function fixCases(ctx) {
  const dir = path.join(G.STORE, 'fixcases'); mkdirSync(dir, { recursive: true });
  const ns = Object.keys(ctx.FIX || {}).filter(n => /^\d{14}$/.test(n));
  const need = ns.filter(n => !existsSync(path.join(dir, n + '.json'))).slice(0, 20);
  if (need.length) {
    let texts = {};
    try { texts = ctx.fetchDocs_(need); } catch (e) { console.log('[고친 사례] 원문 받기 오류', e.message); }
    need.forEach(n => { if (texts[n]) writeFileSync(path.join(dir, n + '.json'), JSON.stringify({ n, nm: KNAME[ctx.FIX[n].k] || KNAME.own, xml: texts[n] })); });
  }
  let pinned = 0, open = 0;
  ns.forEach(n => {
    const f = path.join(dir, n + '.json'); if (!existsSync(f)) return;
    const c = JSON.parse(readFileSync(f, 'utf8')), want = {};
    ctx.FIX_CLS.forEach(k => { if (ctx.FIX[n][k] != null) want[k] = Math.abs(Number(ctx.FIX[n][k]) || 0); });
    const d = ctx.parseDoc_(c.nm, c.xml), got = {};
    (d.l || []).forEach(l => { if (l.c in want) got[l.c] = (got[l.c] || 0) + Math.abs(l.q || 0); });
    const same = Object.keys(want).every(k => (got[k] || 0) === want[k]);
    c.want = want;
    if (same) { c.pinned = 1; pinned++; } else { open++; console.log('[고친 사례] 앱 해석이 아직 다름', n, ctx.FIX[n].corp || '', JSON.stringify(want), '앱', JSON.stringify(got)); }
    writeFileSync(f, JSON.stringify(c));
  });
  if (ns.length) console.log(`[고친 사례] ${ns.length}건 · 앱 해석이 맞는 것 ${pinned} · 아직 다른 것 ${open}`);
}

export function runOnce(ctx, ymdArg) {
  const t0 = Date.now();
  if (!process.env.DART_API_KEY) throw new Error('DART_API_KEY 비밀값이 없어요. 저장소 Settings → Secrets → Actions에 넣어 주세요.');
  const ymd = ymdArg || ctx.ymd_(new Date());
  let out, rounds = 0;
  do {
    out = ctx.refresh(ymd, 270000);
    rounds++;
    G.persist();
    console.log(`round ${rounds}: items ${out.items.length}, pending ${JSON.stringify(out.pending)}`);
  } while (out.pending && Date.now() - t0 < (BUDGET_MIN - 5) * 60000);
  return { ymd, out };
}

// 사업보고서 "사업의 내용" 점검: BIZ=종목코드,종목코드 → 최근 두 해 사업보고서의 II장 글을 로그로
function debugBiz(ctx, codes) {
  const meta = JSON.parse(readFileSync(path.join(G.STORE, 'search', 'meta.json'), 'utf8'));
  for (const sc of codes) {
    const x = (meta.list || []).find(y => y[0] === sc); if (!x) { console.log('biz 없음', sc); continue; }
    const j = ctx.dartJson_('list.json', { corp_code: x[1], bgn_de: '20240101', end_de: ctx.ymd_(new Date()), pblntf_detail_ty: 'A001', page_count: 20 });
    const reps = (j.list || []).filter(r => /^사업보고서/.test(r.report_nm.replace(/\[.*?\]/g, '').trim())).slice(0, 2);
    console.log('biz list', sc, x[2], JSON.stringify(reps.map(r => [r.rcept_no, r.report_nm])));
    const texts = ctx.fetchDocs_(reps.map(r => r.rcept_no));
    reps.forEach(r => {
      const t = texts[r.rcept_no] || '';
      const plain = t.replace(/<TABLE[\s\S]*?<\/TABLE>/gi, ' [표] ').replace(/<[^>]+>/g, '\n').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n');
      const a = plain.search(/II\.\s*사업의\s*내용/g), a2 = plain.indexOf('사업의 내용', a + 10);
      const st = plain.search(/\n\s*1\.\s*사업의\s*개요/);
      const en = plain.search(/III\.\s*재무에\s*관한\s*사항/);
      const sec = plain.slice(st > 0 ? st : a, en > st ? en : undefined);
      console.log('biz sec', r.rcept_no, t.length, 'sec', sec.length);
      sec.slice(process.env.BIZ_FROM ? sec.search(new RegExp(process.env.BIZ_FROM)) : 0).slice(0, 30000).split('\n').forEach(line => { if (line.trim()) console.log('biz txt', r.rcept_no, line.trim().slice(0, 400)); });
    });
  }
}

function debugItem(ctx, ymd, code) {
  if (process.env.DEBUG_DOC) {
    const ns = process.env.DEBUG_DOC.split(/[,\s]+/).filter(Boolean), texts = ctx.fetchDocs_(ns);
    ns.forEach(n => {
      const t = texts[n] || '';
      console.log('debug doc', n, t.length, (t.match(/<TABLE/gi) || []).length + '개 표');
      ctx.titledTables_(t).forEach((tb, ti) => { if (tb.rows.some(c => c.some(x => /증여|수증|매수|매도|처분|취득|증감/.test(x)))) { console.log('debug title', n, ti, JSON.stringify(tb.title.slice(-60))); tb.rows.slice(0, 14).forEach(c => console.log('debug tbl', n, ti, JSON.stringify(c).slice(0, 260))); } });
      const d = ctx.parseDoc_(/최대주주등\s*소유주식/.test(t) ? '최대주주등소유주식변동신고서' : /주식등의\s*대량보유/.test(t) ? '주식등의대량보유상황보고서' : '임원ㆍ주요주주특정증권등소유상황보고서', t);
      console.log('debug parsed', n, JSON.stringify((d.l || []).map(l => l.c + ':' + l.r + ':' + l.q)).slice(0, 400), JSON.stringify(d.chk).slice(0, 300));
    });
  }
  const r = ctx.store_('result').get('r:' + ymd);
  try { console.log('debug pref', code, JSON.stringify(ctx.prefCode_(code)), ctx.prefClose_(code, '3우선주(전환)', ymd), ctx.prefClose_(code, '우선주', ymd)); } catch (e) { console.log('debug pref 오류', e.message); }
  (r.items || []).filter(i => i.code === code).forEach(i => { const d = ctx.store_('docs').get('d:' + i.rcept) || {}; console.log('debug kinds', i.rcept, 'pp', d.pp, JSON.stringify((d.l || []).map(l => l.c + ':' + (l.k || ''))));  console.log('debug item', i.rcept, i.kind, i.flr, 'buy', Math.round(i.buy || 0), 'gift', Math.round(i.gift || 0), 'fund', JSON.stringify(i.fund || null), 'lines', JSON.stringify(i.lines || []).slice(0, 400), 'parsed', (d.l || []).map(l => l.c + ':' + l.r + ':' + l.d + ':' + l.w + ':' + l.q + '@' + l.p).join(' ').slice(0, 400), JSON.stringify(d.ratio || null)); });
  let it = (r.items || []).find(i => i.code === code);
  if (!it) { const corp0 = ctx.store_('corp'); const cc = (G.sheetKeys('corp').find(k => /^c:/.test(k) && (corp0.get(k) || {}).s === code) || '').slice(2); if (!cc) return console.log('debug: 없음'); it = { cc, ins: null, ins2: null }; }
  const corp = ctx.store_('corp'), docs = ctx.store_('docs');
  const y = corp.get('yl:' + it.cc);
  console.log('debug yl', y && y.from, y && y.upto, y && y.l && y.l.length, 'ins', JSON.stringify(it.ins), JSON.stringify(it.ins2));
  try {
    const sc = (corp.get('c:' + it.cc) || {}).s || code, since = ctx.ymdShift_(ymd, -365);
    const mk = G.sheetKeys('corp').filter(k => k.startsWith('m:' + sc + ':')).sort().pop(), m = mk ? corp.get(mk) : {};
    const pk = G.sheetKeys('corp').filter(k => k.startsWith('px2:' + sc + ':')).sort().pop(), px = pk ? corp.get(pk) : null;
    const ev = ctx.events_((y && y.l) || [], docs, ctx.priceFn_(px, m.price || null, sc), false, true);
    const o = { buy: 0, gift: 0, per: {} };
    ev.list.forEach(e => { if (!e.d || e.d < since || e.c === 'R') return; if (e.c === 'B') { o.buy += e.amt || 0; o.per[e.w] = (o.per[e.w] || 0) + (e.amt || 0); } else o.gift += e.amt || 0; });
    console.log('debug 1y', since, 'cap', m.cap, mk, 'buy', Math.round(o.buy), 'gift', Math.round(o.gift), 'per', JSON.stringify(o.per), 'done', ev.done, '/', ev.all);
    ev.list.filter(e => e.d >= since && e.c !== 'R').slice(0, 30).forEach(e => console.log('debug ev', e.d, e.c, e.w, e.q, e.p, Math.round(e.amt || 0), e.src, e.n));
  } catch (e) { console.log('debug 1y 오류', e.message); }
  ((y && y.l) || []).filter(x => x.k === 'plan').slice(0, 10).forEach(x => { const d = docs.get('d:' + x.n) || {}; console.log('debug plan', x.n, x.d, x.f, JSON.stringify(d).slice(0, 400)); });
  ((y && y.l) || []).filter(x => !process.env.DEBUG_FROM || (x.d >= process.env.DEBUG_FROM && x.d <= ctx.ymdShift_(process.env.DEBUG_FROM, 365))).filter(x => { const d = docs.get('d:' + x.n) || {}; return (d.l || []).length || d.ratio; }).slice(0, 40).forEach(x => { const d = docs.get('d:' + x.n) || {}; console.log('debug row', x.n, x.d, x.k, x.f, ctx.isInst_(x.f), d.t, d.v, d.err || '', JSON.stringify(d.ratio || null), (d.l || []).slice(0, 12).map(l => l.c + ':' + l.r + ':' + l.d + ':' + l.w + ':' + l.q + '@' + l.p).join(' ')); });
}

export function exportSite(ctx) {
  rmSync(SITE, { recursive: true, force: true });
  for (const d of ['data/r', 'data/sched', 'data/pf']) mkdirSync(path.join(SITE, d), { recursive: true });
  const res = ctx.store_('result'), sched = ctx.store_('sched');
  const dates = [];
  for (const k of G.sheetKeys('result')) {
    const m = k.match(/^r:(\d{8})$/); if (!m) continue;
    const v = res.get(k); if (!v) continue;
    writeFileSync(path.join(SITE, 'data/r', m[1] + '.json'), JSON.stringify(v));
    dates.push(m[1]);
    // 검증 점검: 최근 날짜에 두 해석이 다르거나 원문을 못 읽은 공시
    if (m[1] >= ctx.ymdShift_(G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd'), -5)) (v.verify || []).filter(x => x.ok === false || x.err).forEach(x => console.log('[검증 다름]', m[1], x.corp, x.k, x.flr, x.err ? '원문 못 읽음 ' + x.err : x.why, x.n));
  }
  for (const k of G.sheetKeys('sched')) {
    const m = k.match(/^sc2:(\d+):(\d{8})$/); if (!m) continue;
    const v = sched.get(k); if (v) writeFileSync(path.join(SITE, 'data/sched', m[1] + '_' + m[2] + '.json'), JSON.stringify(v));
  }
  let pfN = 0, pfE = 0, pfR = 0;
  // 6시간이 지나 캐시에서 빠진 종목설명도 마지막으로 받은 것을 계속 보여 줍니다.
  const keep = path.join(G.STORE, 'pfkeep'); mkdirSync(keep, { recursive: true });
  for (const [k, v] of G.cacheEntries('pf7:')) { try { if (JSON.parse(v).pf) writeFileSync(path.join(keep, k.slice(4) + '.json'), v); } catch (e) {} }
  for (const f of readdirSync(keep)) if (f.endsWith('.json')) writeFileSync(path.join(SITE, 'data/pf', f), readFileSync(path.join(keep, f)));
  for (const [k, v] of G.cacheEntries('pf7:')) {
    writeFileSync(path.join(SITE, 'data/pf', k.slice(4) + '.json'), v);
    try { const o = JSON.parse(v); pfN++; if (o.pf.estSrc) pfE++; if (o.pf.reports && o.pf.reports.length) pfR++; if (pfN === 1) console.log('종목설명 예시', k, JSON.stringify(o.pf.per), o.pf.estNote || '', o.pf.repNote || '', JSON.stringify(o.pf.val || null), JSON.stringify(o.pf.now || null), JSON.stringify((o.pf.reports || [])[0] || null)); } catch (e) {}
  }
  console.log(`종목설명 ${pfN}개 · 예상 실적 붙은 것 ${pfE} · 리포트 있는 것 ${pfR}`);
  dates.sort();
  writeFileSync(path.join(SITE, 'data/index.json'), JSON.stringify({
    latest: dates[dates.length - 1] || null, dates, ver: ctx.APP_VERSION,
    built: ctx.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm')
  }));
  const html = readFileSync(path.join(ROOT, 'app', 'Index.html'), 'utf8')
    .replace('<head>', '<head>\n<script>window.STATIC_SITE = true;</script>');
  writeFileSync(path.join(SITE, 'index.html'), html);
  writeFileSync(path.join(SITE, '.nojekyll'), '');
  try { writeFileSync(path.join(SITE, 'data/fix.json'), readFileSync(path.join(ROOT, 'fix', 'fix.json'))); } catch (e) {} // 고른 기록(열쇠 없는 기기에서 보기)
  // 사업의 내용 요약(bizdata, 관리자가 수동 실행한 결과)
  try { const bd = path.join(ROOT, 'bizdata'); if (existsSync(bd)) { mkdirSync(path.join(SITE, 'data/biz'), { recursive: true }); for (const f of readdirSync(bd)) if (/^\d{6}\.json$/.test(f)) writeFileSync(path.join(SITE, 'data/biz', f), readFileSync(path.join(bd, f))); } } catch (e) {}
  // 손으로 쓴 요약이 없거나 예전 해의 요약뿐인 종목은 사업보고서 원문 발췌(자동)를 보여 줍니다.
  try {
    const sd = path.join(ROOT, 'bizsrc'); let na = 0;
    if (existsSync(sd)) {
      for (const f of readdirSync(sd)) {
        if (!/^\d{6}\.json$/.test(f)) continue;
        const src = JSON.parse(readFileSync(path.join(sd, f), 'utf8')), bf = path.join(ROOT, 'bizdata', f);
        const old = existsSync(bf) ? JSON.parse(readFileSync(bf, 'utf8')) : null;
        if (old && old.summary && old.summary.length && Number(old.y) >= Number(src.y)) continue;
        const lines = autoLines(src); if (!lines.length) continue;
        writeFileSync(path.join(SITE, 'data/biz', f), JSON.stringify({ corp: src.corp, y: src.y, n: src.n, summary: lines, auto: 1 })); na++;
      }
    }
    console.log('[사업의 내용] 자동 발췌', na, '종목');
  } catch (e) { console.log('[사업의 내용] 자동 발췌 오류', e.message); }
  try { mkdirSync(path.join(SITE, 'data/macro'), { recursive: true }); writeFileSync(path.join(SITE, 'data/macro/photo.json'), readFileSync(path.join(ROOT, 'app', 'macro_photo.json'))); } catch (e) {}
  try { console.log('공시·뉴스 파일', exportExtras(SITE)); } catch (e) { console.log('공시·뉴스 내보내기 오류', e.message); }
  try { console.log('수급 파일', exportFlow(SITE)); } catch (e) { console.log('수급 내보내기 오류', e.message); }
  try { console.log('섹터 날짜', exportSector(SITE)); } catch (e) { console.log('섹터 내보내기 오류', e.message); }
  try { console.log('거시지표 날짜', exportBreadth(SITE)); } catch (e) { console.log('거시지표 내보내기 오류', e.message); }
  try { console.log('종목검색 파일', exportSearch(SITE)); } catch (e) { console.log('종목검색 내보내기 오류', e.message); }
  return dates;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try { await import('./probe.mjs'); } catch (e) { console.log('[probe] 오류', e.message); }
  const ctx = loadApp();
  try {
    const { ymd, out } = runOnce(ctx, process.env.YMD);
    { const V = out.verify || []; const bad = V.filter(v => v.ok === false); console.log(`[검증] ${ymd} 공시 ${V.length}건 · 일치 ${V.filter(v => v.ok).length} · 다름 ${bad.length} · 대조 줄 없음 ${V.filter(v => v.ok == null).length}`); bad.slice(0, 15).forEach(v => console.log('[검증 다름]', v.corp, v.k, v.flr, v.n, v.why)); }
    console.log(`done ${ymd}: ${out.items.length} items`);
    { const cg = (out.items || []).filter(i => i.kind === 'chg' || (i.group || []).some(g => g.kind === 'chg')); console.log(`[최대주주변경] ${ymd} 카드 ${cg.length}건`, cg.map(i => i.corp + ':' + (i.gift ? '증여' : '') + (i.buy ? '매수' : '')).join(' ')); }
    try { fixCases(ctx); } catch (e) { console.log('[고친 사례] 오류', e.message); }
    if (process.env.CHG_DEBUG) { // 최대주주 변경 공시 점검: 그날 거래소 공시에서 찾아 표를 찍음
      try {
        const ymd0 = process.env.CHG_DEBUG, hits = [];
        for (let page = 1; page < 30; page++) {
          const j = ctx.dartJson_('list.json', { bgn_de: ymd0, end_de: ymd0, pblntf_ty: 'I', page_no: page, page_count: 100 });
          (j.list || []).forEach(x => { if (/최대주주/.test(x.report_nm) && !/소유주식변동/.test(x.report_nm.replace(/\s/g, ''))) hits.push(x); });
          if (page >= Number(j.total_page || 1)) break;
        }
        hits.forEach(x => console.log('chgdbg list', x.rcept_no, x.corp_name, x.stock_code, x.report_nm, x.flr_nm));
        const pick = hits.slice(0, 4), texts = ctx.fetchDocs_(pick.map(x => x.rcept_no));
        pick.forEach(x => { const t = texts[x.rcept_no] || ''; ctx.titledTables_(t).forEach((tb, ti) => { console.log('chgdbg title', x.rcept_no, ti, JSON.stringify(tb.title.slice(-50))); tb.rows.slice(0, 30).forEach(c => console.log('chgdbg tbl', x.rcept_no, ti, JSON.stringify(c).slice(0, 300))); }); });
      } catch (e) { console.log('chgdbg 오류', e.message); }
    }
    if (process.env.PF_DEBUG) { // 종목설명 예상치 점검: 와이즈리포트 표 머리와 매출액·영업이익 줄
      try {
        const code = process.env.PF_DEBUG;
        const w = G.UrlFetchApp.fetch('https://navercomp.wisereport.co.kr/v2/company/c1010001.aspx?cmp_cd=' + code, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.naver.com/' } }).getContentText('UTF-8');
        const m = w.match(/encparam\s*[:=]\s*['"]([^'"]+)['"]/);
        const u = 'https://navercomp.wisereport.co.kr/v2/company/ajax/cF1001.aspx?cmp_cd=' + code + '&fin_typ=0&freq_typ=Y' + (m ? '&encparam=' + encodeURIComponent(m[1]) : '');
        const t = G.UrlFetchApp.fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://navercomp.wisereport.co.kr/v2/company/c1010001.aspx?cmp_cd=' + code } }).getContentText('UTF-8');
        ctx.tables_(t).forEach((rows, ti) => rows.slice(0, 8).forEach(r => console.log('pfdbg', ti, JSON.stringify(r).slice(0, 400))));
        console.log('pfdbg est', JSON.stringify(ctx.consensus_(code, w)).slice(0, 800));
        const f = G.UrlFetchApp.fetch('https://m.stock.naver.com/api/stock/' + code + '/finance/annual', { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://m.stock.naver.com/' } }).getContentText('UTF-8');
        console.log('pfdbg annual', f.slice(0, 1500));
      } catch (e) { console.log('pfdbg 오류', e.message); }
    }
    if (process.env.BIZ) { try { debugBiz(ctx, process.env.BIZ.split(/[,\s]+/).filter(Boolean)); } catch (e) { console.log('biz 오류', e.message); } }
    { // DEBUG_CODE가 없으면 runner/debug.txt에 적힌 종목코드를 정기 실행에서도 찍어 봅니다.
      let codes = process.env.DEBUG_CODE ? [process.env.DEBUG_CODE] : [];
      if (!codes.length && existsSync(path.join(HERE, 'debug.txt'))) codes = readFileSync(path.join(HERE, 'debug.txt'), 'utf8').split(/\s+/).filter(Boolean);
      for (const c of codes) { try { debugItem(ctx, ymd, c); } catch (e) { console.log('debug 오류', e.message); } }
    }
    // 지난 평일 중 아직 안 만든 날짜, 덜 끝난 날짜, 예전 규칙으로 만든 날짜를 채웁니다. 최근 7일까지.
    if (!process.env.YMD) {
      const res = ctx.store_('result'), until = Math.min(Date.now() + 8 * 60000, T0 + (JOB_MIN - 10) * 60000);
      const days = [];
      for (let i = 1; i <= 7; i++) days.push(ctx.ymdShift_(ymd, -i));
      // 고른 값이 있는 공시의 날짜(최근 60일)도 다시 만듭니다.
      Object.keys(ctx.FIX || {}).map(n => n.slice(0, 8)).filter(d => d < ymd && d >= ctx.ymdShift_(ymd, -60) && !days.includes(d) && res.get('r:' + d)).forEach(d => days.push(d));
      for (const d of days) {
        if (Date.now() >= until) break;
        const dow = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6))).getUTCDay();
        if (dow === 0 || dow === 6) continue;
        let r = res.get('r:' + d);
        if (r && !r.pending && r.rv === ctx.INST_V && (r.fxh || '') === ctx.FIXH && r.ck === 2) continue; // 규칙이나 고른 값이 바뀌었으면 지난 날짜도 다시 만듭니다
        try {
          do { r = ctx.refresh(d, Math.max(30000, Math.min(270000, until - Date.now()))); G.persist(); console.log(`지난 날짜 ${d}: ${r.items.length}건, 남은 작업 ${JSON.stringify(r.pending)}`); } while (r.pending && Date.now() < until);
        } catch (e) { console.log('지난 날짜 오류', d, e.message); break; }
      }
    }
    // 지난 날짜 카드의 종목설명이 비지 않게: 아직 받아 둔 적 없는 종목만 네이버에서 받습니다(OpenDART는 쓰지 않음).
    try {
      const keep = path.join(G.STORE, 'pfkeep'); mkdirSync(keep, { recursive: true });
      const res2 = ctx.store_('result'), need = new Set();
      for (const k of G.sheetKeys('result')) { const v = res2.get(k); ((v && v.items) || []).forEach(i => { if (i.code && !existsSync(path.join(keep, i.code + '.json')) && !G.CacheService.getScriptCache().get('pf7:' + i.code)) need.add(i.code); }); }
      // 종목검색에서도 종목설명을 볼 수 있게: 카드 종목 다음으로, 상장 종목을 시가총액 순서로 조금씩 받습니다.
      let nAll = 0;
      try { const meta0 = JSON.parse(readFileSync(path.join(G.STORE, 'search', 'meta.json'), 'utf8')); (meta0.list || []).forEach(x => { if (x[0] && !existsSync(path.join(keep, x[0] + '.json')) && !need.has(x[0]) && !G.CacheService.getScriptCache().get('pf7:' + x[0])) { need.add(x[0]); nAll++; } }); } catch (e) {}
      const until2 = Date.now() + Number(process.env.PF_MIN || 4) * 60000; let got = 0;
      // 받지 못한 종목은 .bad 표시를 남겨 7일 동안 다시 시도하지 않습니다(한 종목 때문에 시간을 다 쓰지 않게).
      const bad = c => { try { const f = path.join(keep, c + '.bad'); return existsSync(f) && Date.now() - Number(readFileSync(f, 'utf8')) < 7 * 86400000; } catch (e) { return false; } };
      let slow = 0;
      for (const code of need) {
        if (Date.now() > until2) break;
        if (bad(code)) continue;
        const t1 = Date.now(); let r = null;
        try { r = ctx.getProfile(code); got++; } catch (e) { console.log('종목설명 오류', code, e.message); }
        if (!r || !r.pf || !r.pf.per || !r.pf.per.length) writeFileSync(path.join(keep, code + '.bad'), String(Date.now()));
        if (Date.now() - t1 > 20000 && slow++ < 5) console.log('종목설명 느림', code, Date.now() - t1, 'ms');
      }
      console.log(`종목설명 새로 받기 ${got}/${need.size} (종목검색용 남은 것 ${nAll})`);
    } catch (e) { console.log('종목설명 받기 오류', e.message); }
    // 당일 섹터(업종) 등락과 종목 수급: 네이버 금융 업종 시세, OpenDART는 쓰지 않음
    try {
      await sectorStep(Math.min(Date.now() + 3 * 60000, T0 + (JOB_MIN - 14) * 60000));
      await supplyStep(Math.min(Date.now() + Number(process.env.SUPPLY_MIN || 5) * 60000, T0 + (JOB_MIN - 13) * 60000));
    } catch (e) { console.log('[섹터] 오류', e.message); }
    // 종목별 투자자 수급(기관 세부까지): KRX 정보데이터시스템
    try { await flowStep(Math.min(Date.now() + Number(process.env.FLOW_MIN || 4) * 60000, T0 + (JOB_MIN - 12) * 60000)); } catch (e) { console.log('[수급] 오류', e.message); }
    try { await periodStep(Math.min(Date.now() + 2 * 60000, T0 + (JOB_MIN - 12) * 60000)); } catch (e) { console.log('[섹터] 기간 오류', e.message); }
    // 종목 화면의 최근 공시(OpenDART 공시검색, 날짜마다 전 종목)와 최근 뉴스(네이버 증권)
    try { let nDis = 0; try { nDis = readdirSync(path.join(G.STORE, 'dis')).length; } catch (e) {} disStep(ctx, Math.min(Date.now() + (nDis < 180 ? 8 : 2) * 60000, T0 + (JOB_MIN - 12) * 60000)); } catch (e) { console.log('[공시목록] 오류', e.message); } // 지난 6개월을 다 모을 때까지는 길게
    try {
      const res = ctx.store_('result'), first = [];
      for (let i = 0; i <= 3; i++) { const r = res.get('r:' + ctx.ymdShift_(ymd, -i)); ((r && r.items) || []).forEach(it => { if (it.code) first.push(it.code); }); }
      const meta = JSON.parse(readFileSync(path.join(G.STORE, 'search', 'meta.json'), 'utf8'));
      await newsStep(first, (meta.list || []).map(x => x[0]), Math.min(Date.now() + Number(process.env.NEWS_MIN || 2) * 60000, T0 + (JOB_MIN - 12) * 60000));
    } catch (e) { console.log('[뉴스] 오류', e.message); }
    // 거시지표(12MF EPS 상향 종목 비율): 네이버 기업분석 컨센서스, OpenDART는 쓰지 않음
    try {
      const meta = JSON.parse(readFileSync(path.join(G.STORE, 'search', 'meta.json'), 'utf8'));
      await breadthStep(Math.min(Date.now() + Number(process.env.BREADTH_MIN || 10) * 60000, T0 + (JOB_MIN - 12) * 60000), meta.list || []);
    } catch (e) { console.log('[거시] 오류', e.message); }
    // 종목검색 자료 모으기: 평일 낮(7~22시)에는 짧게, 밤·주말에는 길게
    const dow = Number(G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'u'));
    const hour = Number(G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'H'));
    const day = dow <= 5 && hour >= 7 && hour < 22;
    const mins = process.env.SEARCH_MIN ? Number(process.env.SEARCH_MIN) : Number(day ? (process.env.SEARCH_MIN_DAY || 8) : (process.env.SEARCH_MIN_NIGHT || 40));
    const deadline = Math.min(Date.now() + mins * 60000, T0 + (JOB_MIN - 4) * 60000);
    if (deadline - Date.now() > 90000) searchStep(ctx, deadline);
  } finally {
    G.persist();
    const dates = exportSite(ctx);
    console.log('site dates', dates.join(','));
    try { const { shots } = await import('./shot.mjs'); await shots(SITE); } catch (e) { console.log('[shot] 오류', e.message); }
  }
}
