// 종목검색 자료: 상장 종목 전체의 3년 주가와 3년 내부자 매수·매도·증여를 조금씩 모아 둡니다.
// - 주가는 네이버 금융에서 받고(OpenDART 한도와 무관), 내부자 공시는 OpenDART 하루 한도 안에서
//   시가총액이 큰 종목부터 차례로 읽습니다. 다 읽은 종목은 그 뒤로 새 공시만 더합니다.
// - 결과는 store/search/out/종목코드.json 에 두고, 페이지를 만들 때 site/data/s/ 로 복사합니다.
import { readFileSync, writeFileSync, mkdirSync, existsSync, cpSync, readdirSync } from 'node:fs';
import path from 'node:path';
import * as G from './shim.mjs';

const DIR = path.join(G.STORE, 'search');
const CO = path.join(DIR, 'co'), PX = path.join(DIR, 'px'), OUT = path.join(DIR, 'out');
const DAYS = 1095;          // 3년
const SV = 1;               // 검색 자료 형식 버전
const LIMIT = Number(process.env.DART_DAILY_LIMIT || 17000); // OpenDART 하루 요청 중 여기까지만 씁니다(한도 약 2만 건)
const UA = { 'User-Agent': 'Mozilla/5.0' };
const rj = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch (e) { return d; } };
const wj = (f, o) => writeFileSync(f, JSON.stringify(o));
const log = (...a) => console.log('[검색]', ...a);

export function searchStep(ctx, deadline) {
  for (const d of [CO, PX, OUT]) mkdirSync(d, { recursive: true });
  const today = ctx.ymd_(new Date());
  const hour = Number(G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'H'));
  const left = () => deadline - Date.now();
  const meta = rj(path.join(DIR, 'meta.json'), {});
  meta.px = meta.px || {}; meta.built = meta.built || {}; meta.dirty = meta.dirty || {};
  const changed = new Set();
  const quotaOk = () => G.dartUsed() < LIMIT && meta.quotaHit !== today;
  const save = () => wj(path.join(DIR, 'meta.json'), meta);
  const stat = { px: 0, docs: 0, built: 0 };

  try {
    // 1) 종목 목록 (DART 고유번호표는 7일마다, 네이버 시가총액 순위는 하루 한 번)
    buildIndex(ctx, meta, today);
    save();
    if (!meta.list || !meta.list.length) { log('종목 목록을 아직 못 만들었어요'); return stat; }
    const byCc = {};
    meta.list.forEach(x => { byCc[x[1]] = x; });

    // 2) 이미 다 읽은 종목에 새로 올라온 공시 더하기
    addNewRows(ctx, meta, today, byCc, quotaOk);
    save();

    // 2-1) 섹터검색용 기업개요 (네이버 종목분석, 30일마다)
    const dsDeadline = Date.now() + left() * 0.2;
    stat.desc = updateDescs(ctx, meta, today, () => Date.now() < dsDeadline);
    // 3) 주가 (시간의 절반까지만)
    const pxDeadline = Date.now() + left() * 0.5;
    stat.px = updatePrices(ctx, meta, today, hour, () => Date.now() < pxDeadline, changed);
    save();

    // 4) 내부자 공시 원문: 새 공시가 붙은 종목 → 오늘 목록에 나온 종목 → 시가총액 큰 순
    const order = [];
    const seen = {};
    const push = cc => { if (byCc[cc] && !seen[cc]) { seen[cc] = 1; order.push(cc); } };
    Object.keys(meta.dirty).forEach(push);
    const r = ctx.store_('result').get('r:' + today);
    ((r && r.items) || []).forEach(it => push(it.cc));
    meta.trDone = meta.trDone || {};
    meta.r1Done = meta.r1Done || {};
    meta.list.forEach(x => { if (meta.built[x[1]] && (!meta.trDone[x[1]] || !meta.r1Done[x[1]])) push(x[1]); }); // 자사주 목록·선택권 행사 구분이 없는 예전 완료 종목
    meta.fpDone = meta.fpDone || {};
    if (meta.fpV !== 3) { meta.fpDone = {}; meta.fpV = 3; } // 차입금 표(사람별 + 대출 목록)를 다시 읽기
    meta.list.forEach(x => { if (meta.built[x[1]] && !meta.fpDone[x[1]]) push(x[1]); }); // 차입금 표를 사람별로 다시 읽을 완료 종목
    meta.tvDone = meta.tvDone || {}; // 시간외매매(+)를 매수로 다시 읽을 완료 종목(종목검색 3년 자료)
    meta.list.forEach(x => { if (meta.built[x[1]] && !meta.tvDone[x[1]]) push(x[1]); });
    meta.kpDone = meta.kpDone || {}; // 우선주가 상장된 회사의 매수·증여를 우선주 종가로 다시 셀 완료 종목
    meta.list.forEach(x => { if (meta.built[x[1]] && prefBase().has(x[0]) && !meta.kpDone[x[1]]) push(x[1]); });
    meta.plDone = meta.plDone || {};
    if (meta.plV !== ctx.PV_PLAN) { meta.plDone = {}; meta.plV = ctx.PV_PLAN; } // 거래계획 해석이 바뀌면 다시 읽기
    ['126730', '071050'].forEach(sc => { const x = meta.list.find(y => y[0] === sc); if (x && !meta.plDone[x[1]]) push(x[1]); }); // 사용자가 물어본 종목 먼저
    meta.list.forEach(x => { if (meta.built[x[1]] && !meta.plDone[x[1]]) push(x[1]); }); // 거래계획을 2년치로 다시 읽을 완료 종목
    // 사용자가 먼저 보고 싶다고 한 종목(runner/priority.txt, 종목코드 한 줄에 하나)
    try { readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'priority.txt'), 'utf8').split(/\s+/).forEach(sc => { const x = meta.list.find(y => y[0] === sc); if (x && !meta.built[x[1]]) push(x[1]); }); } catch (e) {}
    meta.list.forEach(x => { if (!meta.built[x[1]]) push(x[1]); });
    for (const cc of order) {
      if (left() < 60000 || !quotaOk()) break;
      const x = byCc[cc];
      const res = buildCompany(ctx, meta, x, today, () => left() > 45000 && quotaOk());
      stat.docs += res.read;
      if (res.touched) changed.add(x[0]);
      if (res.full) { if (!meta.built[cc]) stat.built++; meta.built[cc] = 1; meta.r1Done = meta.r1Done || {}; meta.r1Done[cc] = 1; meta.fpDone = meta.fpDone || {}; meta.fpDone[cc] = 1; if (res.plFull) meta.plDone[cc] = 1; meta.tvDone[cc] = 1; meta.kpDone = meta.kpDone || {}; meta.kpDone[cc] = 1; delete meta.dirty[cc]; }
      save();
    }
  } catch (e) {
    log('중단:', e && e.message || e);
  }

  // 5) 바뀐 종목의 검색 결과 파일 만들기
  const byCode = {};
  (meta.list || []).forEach(x => {
    byCode[x[0]] = x;
    // 주가만 받아 두고 결과 파일을 아직 못 만든 종목도 채웁니다.
    if (!existsSync(path.join(OUT, x[0] + '.json')) && existsSync(path.join(PX, x[0] + '.json'))) changed.add(x[0]);
  });
  // 기관 판단 규칙이 바뀌면 만들어 둔 종목 결과를 모두 다시 만듭니다(원문은 다시 받지 않음).
  // 사용자가 고른 값이 바뀌면 그 종목 결과를 다시 만듭니다.
  if ((meta.fixH || '') !== (ctx.FIXH || '')) {
    Object.values(ctx.FIX || {}).forEach(f => { if (f && f.sc) changed.add(f.sc); });
    Object.values(ctx.DUP || {}).forEach(f => { if (f && f.sc) changed.add(f.sc); }); // 중복 확인에서 고른 종목도 다시 만들기
    (meta.fixSc || []).forEach(sc => changed.add(sc)); // 지워진 값도 되돌리기
    meta.fixSc = Object.values(ctx.FIX || {}).concat(Object.values(ctx.DUP || {})).map(f => f && f.sc).filter(Boolean);
    meta.fixH = ctx.FIXH || '';
  }
  if (meta.instV !== ctx.INST_V) {
    (meta.list || []).forEach(x => { if (meta.built[x[1]]) changed.add(x[0]); });
    meta.instV = ctx.INST_V;
  }
  for (const sc of changed) {
    const x = byCode[sc]; if (!x) continue;
    try { wj(path.join(OUT, sc + '.json'), buildOut(ctx, x, today)); } catch (e) { log('결과 파일 오류', sc, e.message); }
  }
  meta.at = G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
  save();
  const firstTodo = (meta.list || []).findIndex(x => !meta.built[x[1]]);
  if (firstTodo >= 0) log(`시가총액 순서로 ${firstTodo + 1}번째(${meta.list[firstTodo][2]})부터 남음`);
  ['004170'].forEach(sc => { const x = (meta.list || []).find(y => y[0] === sc); if (x) log('확인', x[2], meta.built[x[1]] ? '완료' : '남음'); });
  log(`주가 ${stat.px}종목 · 원문 ${stat.docs}건 · 완료 ${stat.built}종목 · 누적 완료 ${Object.keys(meta.built).length}/${(meta.list || []).length} · 오늘 OpenDART ${G.dartUsed()}건`);
  return stat;
}

/* ---------- 종목 목록 ---------- */
function buildIndex(ctx, meta, today) {
  if (!meta.corp || !meta.corpAt || meta.corpAt < ctx.ymdShift_(today, -7)) {
    try {
      const r = G.UrlFetchApp.fetch(ctx.dartReq_('corpCode.xml', {}).url);
      const files = G.Utilities.unzip(r.getBlob());
      const xml = files[0].getDataAsString('UTF-8');
      const corp = {};
      for (const blk of xml.split('<list>')) {
        const g = t => { const m = blk.match(new RegExp('<' + t + '>\\s*([^<]*?)\\s*</' + t + '>')); return m ? m[1] : ''; };
        const sc = g('stock_code');
        if (/^[0-9A-Z]{6}$/.test(sc)) corp[sc] = [g('corp_code'), g('corp_name')];
      }
      if (Object.keys(corp).length > 1000) { meta.corp = corp; meta.corpAt = today; log('DART 고유번호표', Object.keys(corp).length, '종목'); }
    } catch (e) { log('DART 고유번호표를 받지 못했어요', e.message); }
  }
  if (!meta.corp) return;
  if (meta.listAt === today && meta.listOk && meta.list && meta.list.length && meta.list[0].length >= 5) return;
  let nav = [];
  try { nav = naverList(); } catch (e) { log('네이버 시가총액 순위를 받지 못했어요', e.message); }
  let list;
  if (nav.length > 500) {
    list = nav.filter(x => meta.corp[x.sc]).map(x => [x.sc, meta.corp[x.sc][0], x.name, x.mkt, x.cap]); // cap: 억원
    meta.listOk = true;
  } else if (meta.list && meta.list.length && meta.listOk) {
    return; // 어제 목록을 그대로 씁니다
  } else {
    list = Object.keys(meta.corp).map(sc => [sc, meta.corp[sc][0], meta.corp[sc][1], '']);
  }
  meta.list = list; meta.listAt = nav.length > 500 ? today : null;
  if (list[0]) log('시가총액 단위 확인', list[0][2], list[0][4]); // 네이버 순위를 못 받았으면 다음 실행 때 다시 시도
  log('검색 종목', list.length);
}

function naverList() {
  // 1) 네이버 증권 모바일 시가총액 순위(JSON)
  try {
    const out = [];
    ['KOSPI', 'KOSDAQ'].forEach(mk => {
      const u = p => ({ url: `https://m.stock.naver.com/api/stocks/marketValue/${mk}?page=${p}&pageSize=100`, headers: UA });
      const j0 = JSON.parse(G.UrlFetchApp.fetch(u(1).url, { headers: UA }).getContentText('UTF-8'));
      const pages = Math.min(40, Math.ceil(Number(j0.totalCount || 0) / 100));
      const all = [j0];
      const reqs = []; for (let p = 2; p <= pages; p++) reqs.push(u(p));
      for (let i = 0; i < reqs.length; i += 20) G.UrlFetchApp.fetchAll(reqs.slice(i, i + 20)).forEach(r => { try { all.push(JSON.parse(r.getContentText('UTF-8'))); } catch (e) {} });
      all.forEach(j => (j.stocks || []).forEach(x => {
        if (x.itemCode) out.push({ sc: x.itemCode, name: x.stockName, mkt: mk === 'KOSPI' ? '코스피' : '코스닥', cap: Number(String(x.marketValue || x.marketValueRaw || 0).replace(/[^\d.]/g, '')) || 0 });
      }));
    });
    log('네이버 모바일 순위', out.length, '종목');
    if (out.length > 500) { const seen = {}; return out.filter(x => !seen[x.sc] && (seen[x.sc] = 1)).sort((a, b) => b.cap - a.cap); }
  } catch (e) { log('네이버 모바일 순위 오류', e.message); }
  return naverPcList();
}

function naverPcList() {
  const url = (s, p) => ({ url: `https://finance.naver.com/sise/sise_market_sum.naver?sosok=${s}&page=${p}`, headers: UA });
  const fr = G.UrlFetchApp.fetchAll([url(0, 1), url(1, 1)]);
  const first = fr.map(r => r.getContentText('EUC-KR'));
  log('네이버 순위 첫 쪽', fr.map(r => r.getResponseCode()).join(','), first.map(h => h.length).join(','), (first[0].match(/tltle/g) || []).length + '개');
  const lastOf = h => { const m = h.match(/pgRR[\s\S]*?page=(\d+)/); return m ? Number(m[1]) : 1; };
  const out = [];
  [0, 1].forEach(s => {
    const pages = [first[s]];
    const reqs = [];
    for (let p = 2; p <= Math.min(lastOf(first[s]), 80); p++) reqs.push(url(s, p));
    for (let i = 0; i < reqs.length; i += 20) G.UrlFetchApp.fetchAll(reqs.slice(i, i + 20)).forEach(r => pages.push(r.getContentText('EUC-KR')));
    pages.forEach(h => {
      for (const tr of h.split(/<tr\b/i)) {
        const m = tr.match(/main\.naver\?code=([0-9A-Z]{6})"[^>]*class="tltle"[^>]*>([^<]+)</);
        if (!m) continue;
        const nums = [...tr.matchAll(/<td class="number[^"]*"[^>]*>([\s\S]*?)<\/td>/g)].map(x => x[1].replace(/<[^>]+>/g, '').replace(/[^\d.]/g, ''));
        out.push({ sc: m[1], name: m[2].trim(), mkt: s ? '코스닥' : '코스피', cap: Number(nums[4]) || 0 });
      }
    });
  });
  log('네이버 순위', out.length, '종목');
  if (out.length < 500) { const i = Math.max(0, first[0].indexOf('code=')); log('첫 쪽 일부', first[0].slice(i, i + 300).replace(/\s+/g, ' ')); }
  const seen = {};
  return out.filter(x => !seen[x.sc] && (seen[x.sc] = 1)).sort((a, b) => b.cap - a.cap);
}

/* ---------- 새 공시 더하기 ---------- */
function addNewRows(ctx, meta, today, byCc, quotaOk) {
  const targets = [];
  const corp = ctx.store_('corp');
  for (let i = 0; i <= 3; i++) {
    const c = corp.get('L:' + ctx.ymdShift_(today, -i));
    if (c && c.keep) targets.push(...c.keep);
  }
  // 하루 한 번, 지난 날짜의 공시 목록을 통째로 한 번 더 훑어 빠진 것을 채웁니다(자동 갱신 시간 밖에 올라온 공시 등).
  const yest = ctx.ymdShift_(today, -1);
  let d = meta.sweep && meta.sweep > ctx.ymdShift_(today, -7) ? meta.sweep : ctx.ymdShift_(today, -7);
  while (d < yest && quotaOk()) {
    d = ctx.ymdShift_(d, 1);
    try {
      ['D', 'I', 'B'].forEach(ty => {
        for (let page = 1; page < 60; page++) {
          const j = ctx.dartJson_('list.json', { bgn_de: d, end_de: d, pblntf_ty: ty, page_no: page, page_count: 100 });
          if (j.status === '013') break;
          (j.list || []).forEach(x => { if (x.stock_code && (ctx.kindOf_(x.report_nm) || (ty === 'B' && isTr(x.report_nm)))) targets.push(x); });
          if (page >= Number(j.total_page || 1)) break;
        }
      });
      meta.sweep = d;
    } catch (e) { log('지난 공시 목록 오류', d, e.message); break; }
  }
  const add = {}, addTr = {};
  targets.forEach(x => {
    if (!byCc[x.corp_code] || !existsSync(path.join(CO, x.corp_code + '.json'))) return;
    if (isTr(x.report_nm)) { (addTr[x.corp_code] = addTr[x.corp_code] || []).push({ n: x.rcept_no, d: String(x.rcept_dt || today).replace(/-/g, ''), nm: x.report_nm.replace(/\s+/g, ' ') }); return; }
    (add[x.corp_code] = add[x.corp_code] || []).push({ n: x.rcept_no, d: String(x.rcept_dt || today).replace(/-/g, ''), nm: x.report_nm, f: x.flr_nm, k: ctx.kindOf_(x.report_nm) });
  });
  new Set(Object.keys(add).concat(Object.keys(addTr))).forEach(cc => {
    const f = path.join(CO, cc + '.json');
    const co = rj(f, null); if (!co || !co.rows) return;
    const have = new Set(co.rows.map(r => r.n));
    const fresh = (add[cc] || []).filter(r => !have.has(r.n) && (have.add(r.n), true));
    const haveT = new Set((co.trl || []).map(r => r.n));
    const freshT = co.trl ? (addTr[cc] || []).filter(r => !haveT.has(r.n) && (haveT.add(r.n), true)) : [];
    if (!fresh.length && !freshT.length) return;
    co.rows.push(...fresh); if (freshT.length) co.trl.push(...freshT); co.full = false;
    wj(f, co);
    meta.dirty[cc] = 1; delete meta.built[cc];
  });
}

/* ---------- 기업개요 (섹터검색) ---------- */
function updateDescs(ctx, meta, today, ok) {
  const f = path.join(DIR, 'desc.json');
  const ds = rj(f, {});
  const old = ctx.ymdShift_(today, -30);
  const need = meta.list.filter(x => !ds[x[0]] || ds[x[0]][0] < old);
  let n = 0;
  for (let i = 0; i < need.length && ok(); i += 20) {
    const chunk = need.slice(i, i + 20);
    let rs;
    try { rs = G.UrlFetchApp.fetchAll(chunk.map(x => ({ url: 'https://navercomp.wisereport.co.kr/v2/company/c1010001.aspx?cmp_cd=' + x[0], headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.naver.com/' } }))); } catch (e) { log('기업개요 오류', e.message); break; }
    rs.forEach((r, k) => {
      if (r.getResponseCode() !== 200) return;
      let sum = [];
      try { sum = ctx.wiseSummary_(r.getContentText('UTF-8')); } catch (e) {}
      ds[chunk[k][0]] = [today, sum.join(' ').slice(0, 600)];
      n++;
    });
  }
  if (n) wj(f, ds);
  if (n || need.length) log('기업개요', n + '종목 받음', '남은 종목', need.length - n);
  return n;
}

/* ---------- 주가 ---------- */
function updatePrices(ctx, meta, today, hour, ok, changed) {
  const stamp = hour >= 16 ? today : ctx.ymdShift_(today, -1);
  const since = ctx.ymdShift_(today, -DAYS);
  const need = meta.list.filter(x => !(meta.px[x[0]] >= stamp));
  let n = 0;
  const codes = {}, fb = { try: 0, ok: 0 };
  for (let i = 0; i < need.length && ok(); i += 20) {
    const chunk = need.slice(i, i + 20);
    const olds = chunk.map(x => rj(path.join(PX, x[0] + '.json'), []));
    const reqs = chunk.map((x, k) => ctx.priceReq_(x[0], olds[k].length ? olds[k][olds[k].length - 1][0] : since, today));
    let rs;
    try { rs = G.UrlFetchApp.fetchAll(reqs); } catch (e) { log('주가 오류', e.message); break; }
    const fbReq = [];
    const adds = rs.map((r, k) => {
      const code = r.getResponseCode();
      codes[code] = (codes[code] || 0) + 1;
      const old = olds[k], from = old.length ? old[old.length - 1][0] : since;
      const add = code === 200 ? ctx.parsePrice_(r.getContentText('UTF-8'), from, today) : [];
      if (!add.length) fbReq.push(k);
      return add;
    });
    // 예비 경로: fchart (최근 800거래일)
    if (fbReq.length) {
      fb.try += fbReq.length;
      try {
        G.UrlFetchApp.fetchAll(fbReq.map(k => ({ url: 'https://fchart.stock.naver.com/sise.nhn?symbol=' + chunk[k][0] + '&timeframe=day&count=800&requestType=0', headers: UA }))).forEach((r, j) => {
          const k = fbReq[j], old = olds[k], from = old.length ? old[old.length - 1][0] : since;
          const txt = r.getContentText('EUC-KR'), re = /data="(\d{8})\|[^|]*\|[^|]*\|[^|]*\|([\d.]+)\|/g; let m;
          while ((m = re.exec(txt))) if (m[1] >= from && m[1] <= today) adds[k].push([m[1], Number(m[2])]);
          if (adds[k].length) fb.ok++;
        });
      } catch (e) { log('주가 예비 경로 오류', e.message); }
    }
    rs.forEach((r, k) => {
      const sc = chunk[k][0];
      const old = olds[k], from = old.length ? old[old.length - 1][0] : since;
      const add = adds[k];
      if (!add.length && !old.length) return;
      if (!add.length && old.length) { meta.px[sc] = stamp; return; }
      const px = old.filter(p => p[0] < from && p[0] >= since).concat(add);
      if (px.length) wj(path.join(PX, sc + '.json'), px);
      meta.px[sc] = stamp; changed.add(sc); n++;
    });
  }
  log('주가 응답', JSON.stringify(codes), '예비 경로', fb.ok + '/' + fb.try, '남은 종목', need.length - n);
  return n;
}

/* ---------- 회사별 3년 공시 ---------- */
// 우선주가 상장된 보통주 코드: 수급 자료(KRX, 그날 거래한 전 종목)에서 끝자리가 0이 아닌 코드의 앞 다섯 자리 + 0
let PREFB = null;
function prefBase() {
  if (PREFB) return PREFB;
  PREFB = new Set();
  try {
    const fd = path.join(G.STORE, 'flow'), fs = readdirSync(fd).filter(f => /^\d{8}\.json$/.test(f)).sort().reverse();
    for (const f of fs) { const j = JSON.parse(readFileSync(path.join(fd, f), 'utf8')); if (!j.v) continue; Object.keys(j.v).forEach(c => { if (!/0$/.test(c)) PREFB.add(c.slice(0, 5) + '0'); }); break; }
  } catch (e) {}
  return PREFB;
}
function buildCompany(ctx, meta, x, today, ok) {
  const [sc, cc, name] = x;
  const f = path.join(CO, cc + '.json');
  let co = rj(f, null);
  const out = { read: 0, touched: false, full: false };
  if (!co || co.v !== SV) co = { v: SV, cc, sc, n: name, rows: null, docs: {} };
  if (!co.rows) {
    try {
      co.rows = ctx.yearList_(cc, ctx.ymdShift_(today, -DAYS), today);
      co.listed = today;
    } catch (e) {
      if (/한도|020/.test(e.message)) meta.quotaHit = today;
      log('공시 목록 오류', name, e.message); return out;
    }
  }
  const needD = d => !d || (d.err && d.err < 3) || (!d.pp && (d.l || []).some(l => l.p && l.p > 5e6)) || ctx.stalePx_(d); // 단가가 500만원 넘게 읽힌 공시(두 줄이 붙은 단가 의심)는 새 해석으로 다시 읽기
  const since = ctx.ymdShift_(today, -DAYS);
  // 자사주 취득결정·신탁계약 목록(3년)
  if (!co.trl) {
    try {
      const l = [];
      for (let page = 1; page < 10; page++) {
        const j = ctx.dartJson_('list.json', { corp_code: cc, bgn_de: since, end_de: today, pblntf_ty: 'B', page_no: page, page_count: 100 });
        if (j.status === '013') break;
        (j.list || []).forEach(t => { if (isTr(t.report_nm)) l.push({ n: t.rcept_no, d: t.rcept_dt, nm: t.report_nm.replace(/\s+/g, ' ') }); });
        if (page >= Number(j.total_page || 1)) break;
      }
      co.trl = l; co.trd = {}; meta.trDone = meta.trDone || {}; meta.trDone[cc] = 1;
    } catch (e) {
      if (/한도|020/.test(e.message)) meta.quotaHit = today;
      log('자사주 목록 오류', name, e.message); return out;
    }
  }
  co.trd = co.trd || {};
  const planFrom = ctx.ymdShift_(today, -731); // 거래계획은 타임라인(2년)에 끝난 것도 보이도록 2년치 읽습니다
  // 기관 대량보유보고서는 보유비율을 담은 해석(rv)이 있어야 합니다
  const needBig = r => { const d = co.docs[r.n]; return d && !d.err && ((r.k === 'big' && ctx.isInst_(r.f) && !d.rv) || (!d.r1 && (d.l || []).some(l => l.c === 'B')) || (d.f && d.f.loan && d.f.lv !== 2)); }; // 차입금 표를 사람별로 다시 읽을 것 // 예전 해석 중 다시 볼 것
  const needPl = r => { const d = co.docs[r.n]; return r.k === 'plan' && d && !d.err && d.pv !== ctx.PV_PLAN; }; // 예전 방식으로 읽은 거래계획
  const needTv = r => { const d = co.docs[r.n]; return (r.k === 'own' || r.k === 'big') && d && !d.err && !d.tv; }; // 시간외매매(+)를 매수로 못 읽던 예전 해석
  // 우선주가 상장된 회사: 주식 종류를 남기지 않던 예전 해석의 매수·증여 공시를 한 번 다시 읽어 우선주 종가로 셉니다(아모레퍼시픽홀딩스 3우선주 증여)
  const needKp = r => { const d = co.docs[r.n]; return prefBase().has(sc) && (r.k === 'own' || r.k === 'big' || r.k === 'mx') && d && !d.err && !d.kp && (d.l || []).some(l => l.c === 'B' || l.c === 'GO' || l.c === 'GI'); };
  const need = co.rows.filter(r => (r.k !== 'plan' ? r.d >= since : r.d >= planFrom) && (needD(co.docs[r.n]) || needBig(r) || needPl(r) || needTv(r) || needKp(r)));
  // 오늘 목록 쪽에서 이미 읽은 원문은 다시 받지 않습니다(매도 줄까지 담긴 해석일 때만).
  const ds = ctx.store_('docs');
  const rest = [];
  need.forEach(r => {
    const e = ds.get('d:' + r.n);
    // 오늘 목록 쪽 해석은 지금 해석 버전과 같을 때만 다시 씁니다(예전엔 대량보유를 v4로 고정해 두어 엠게임 차입금 표를 예전 방식으로 재사용했음).
    const bigOk = !!e && e.v === ctx.docVer_(e.t || r.k) && !(e.fund && e.fund.loan && e.fund.lv !== 2) && !(!e.pp && (e.l || []).some(l => l.p && l.p > 5e6)) && !ctx.stalePx_(e);
    if (e && !e.err && bigOk && ((e.t === 'plan' && e.v === ctx.PV_PLAN) || (Array.isArray(e.l) && (e.s === 1 || e.n === e.l.length)))) { planDiff(name, r, co.docs[r.n], e); co.docs[r.n] = compact(e); }
    else rest.push(r);
  });
  try {
    const trNeed = co.trl.filter(t => needD(co.trd[t.n])).map(t => t.n);
    for (let i = 0; i < trNeed.length && ok(); i += 10) {
      const chunk = trNeed.slice(i, i + 10), texts = ctx.fetchDocs_(chunk);
      chunk.forEach(n => { const t = texts[n]; co.trd[n] = t == null ? { err: ((co.trd[n] && co.trd[n].err) || 0) + 1 } : { amt: ctx.parseTr_(ctx.tables_(t)) }; });
    }
    for (let i = 0; i < rest.length; i += 10) {
      if (!ok()) break;
      const chunk = rest.slice(i, i + 10);
      const texts = ctx.fetchDocs_(chunk.map(r => r.n));
      chunk.forEach(r => {
        const t = texts[r.n];
        if (t == null) { const o = co.docs[r.n]; co.docs[r.n] = { err: (o && o.err || 0) + 1 }; return; }
        const pd = ctx.parseDoc_(r.nm, t); planDiff(name, r, co.docs[r.n], pd); co.docs[r.n] = compact(pd);
        out.read++;
      });
    }
  } catch (e) {
    if (/한도/.test(e.message)) meta.quotaHit = today;
    log('원문 오류', name, e.message);
  }
  co.full = co.rows.filter(r => r.k !== 'plan' && r.d >= since).every(r => !needD(co.docs[r.n])) && co.trl.every(t => !needD(co.trd[t.n]));
  out.plFull = co.rows.filter(r => r.k === 'plan' && r.d >= planFrom).every(r => !needD(co.docs[r.n]) && !needPl(r));
  wj(f, co);
  out.touched = true; out.full = co.full;
  return out;
}

const isTr = nm => { const s = String(nm || '').replace(/\s+/g, ''); return s.indexOf('자기주식취득결정') >= 0 || s.indexOf('자기주식취득신탁계약체결결정') >= 0; };

// 거래계획을 다시 읽어 종류·수량이 바뀐 것을 기록합니다(예전 해석 오류 확인용).
function planDiff(name, r, old, nw) {
  if (!old || !old.pl || !nw || nw.t !== 'plan') return;
  if (old.pl.c !== nw.c || old.pl.q !== nw.q) log('거래계획 다시 읽음', name, r.d, r.f, `${old.pl.typ} ${old.pl.q} → ${nw.typ} ${nw.q}`);
}
function compact(d) {
  if (d.t === 'plan') return { pv: d.v, pl: { c: d.c, typ: d.typ || '', q: d.q || null, per: d.per || '', who: (d.who || []).slice(0, 4), amt: d.amt || null } };
  const o = { l: (d.l || []).filter(l => !(l.c === 'B' && /(선택권|청구권|행사|인수권|전환)/.test(l.r || ''))).map(l => Object.assign({ c: l.c, d: l.d, w: l.w, q: l.q, p: l.p, b: l.b }, /우선/.test(l.k || '') ? { k: l.k } : {})), r1: 1, tv: 1, kp: 1 }; // tv 1: 시간외매매(+/-)도 매수·매도로 읽은 해석 · kp 1: 우선주 줄은 주식 종류(k)를 남긴 해석
  if (d.fund && d.fund.loan) o.f = d.fund;
  if (d.pp) o.pp = d.pp;
  if (d.t === 'big') { o.rv = 1; if (d.ratio) o.ratio = d.ratio; }
  return o;
}

/* ---------- 검색 결과 파일 ---------- */
export function buildOut(ctx, x, today) {
  const [sc, cc, name, mkt] = x;
  const since = ctx.ymdShift_(today, -DAYS);
  const px = rj(path.join(PX, sc + '.json'), []);
  const co = rj(path.join(CO, cc + '.json'), null);
  const rows = co && co.rows ? co.rows.filter(r => r.d >= since && r.d <= today) : [];
  const docs = { get: k => (co && ctx.fixDoc_(k.slice(2), co.docs[k.slice(2)])) || null }; // 사용자가 고른 값은 읽을 때 덮어씀
  const last = px.length ? px[px.length - 1][1] : null;
  const ev = co && co.rows ? ctx.events_(rows, docs, ctx.priceFn_(px, last, sc), true, true) : { list: [], buy: 0, sell: 0, gift: 0, done: 0, all: 0 };
  // 차입금: 취득자금 표에서 그 매수자 이름의 줄에 적힌 차입금만 붙입니다(ctx.loanOf_).
  // 표에 사람 구분이 없는 예전 해석이면 그 공시에서 매수한 사람이 한 명일 때만 붙입니다. 같은 공시를 다시 써도 한 번만.
  // 한 보고서의 그 사람 차입금은 그 보고서에 나온 그 사람의 매수들에 금액 비율로 나눠 붙입니다(엠게임 솜스튜디오: 19.3억을 여러 번 산 매수에 나눔).
  // 매수 한 건은 차입금이 적힌 첫 보고서 하나에서만 몫을 받습니다. 합계(loan)는 매수마다 붙은 몫을 더한 값입니다.
  let loan = 0;
  const buyersOf = n => { const d = co.docs[n]; const s = []; ((d && d.l) || []).forEach(l => { if (l.c === 'B' && l.w && !s.includes(l.w)) s.push(l.w); }); return s; };
  const grp = {};
  if (/^(엠게임|윈스테크넷|카카오게임즈)$/.test(name)) (co && co.rows || []).filter(r => r.k === 'big' && r.d >= '20250101').forEach(r => { const d = co.docs[r.n]; console.log('[차입금 추적] 문서', name, r.n, r.d, r.f, d ? JSON.stringify({ err: d.err, r1: d.r1, f: d.f ? [d.f.lv, d.f.loan, (d.f.per || []).map(p => p.w + ':' + p.loan).join(','), (d.f.loans || []).map(l => l.b + ':' + l.amt).join(',')] : null, B: (d.l || []).filter(l => l.c === 'B').map(l => l.w + ':' + l.q).slice(0, 6) }).slice(0, 300) : '없음'); });
  if (/^(엠게임|윈스테크넷|카카오게임즈)$/.test(name)) ev.list.filter(e => e.c === 'B' && (e.ns || [e.n]).some(n => co.docs[n] && co.docs[n].f)).forEach(e => console.log('[차입금 추적]', name, e.d, e.w, e.q, e.src, JSON.stringify((e.ns || [e.n]).map(n => { const d = co.docs[n]; return [n, d ? (d.f ? [d.f.lv, d.f.loan, (d.f.per || []).map(p => p.w + ':' + p.loan).join(','), (d.f.loans || []).length] : 'f없음') : '문서없음']; }))));
  ev.list.forEach(e => {
    if (e.c !== 'B') return;
    for (const n of (e.ns || [e.n])) {
      const d = co.docs[n];
      if (!d || !d.f || !d.f.loan) continue;
      const f = ctx.loanOf_(d.f, e.w, buyersOf(n));
      if (!f) continue;
      const uk = n + '|' + ctx.personKey_(e.w);
      (grp[uk] = grp[uk] || { f, es: [] }).es.push(e);
      break;
    }
  });
  // "차입금의 경우" 대출 목록은 뒤 보고서에도 그대로 되풀이됩니다. 사람마다 대출(차입자·금액·기간·차입처)을 한 번씩만 셉니다(우림피티에스 한민주: 13·4·5·5억 = 27억).
  const seenLoan = {}, G2 = [], byWho = {}, lim = {}; // lim: 사람마다 차입 한도("차입금의 경우" 대출을 한 번씩 더한 합)
  Object.keys(grp).sort().forEach(uk => {
    const { f, es } = grp[uk], who = uk.split('|')[1];
    const tl = f.list ? (f.tbl || 0) : f.loan; // 이 보고서 개요 표의 그 사람 차입금(이번 거래에 쓴 몫)
    let fs = 0;
    (f.list || []).forEach(l => { const k = who + '|' + l.amt + '|' + String(l.per || '').replace(/\D/g, '').slice(0, 8) + '|' + String(l.lender || '').replace(/\s+/g, ''); if (!seenLoan[k]) { seenLoan[k] = 1; fs += l.amt; const L = lim[who] = lim[who] || { w: es[0].w, amt: 0, n: 0, lenders: [], per: '' }; L.amt += l.amt; L.n++; if (l.lender && !L.lenders.includes(l.lender)) L.lenders.push(l.lender); if (l.per) L.per = l.per; } });
    const g = { f, es, who, tl, fs, n: uk.split('|')[0] }; G2.push(g);
    const wk = who + '|' + uk.slice(0, 4); // 사람·해(보고서 연도)마다 한도를 따로 봅니다(작년 대출과 섞이지 않게)
    const w = byWho[wk] = byWho[wk] || { tl: 0, fs: 0, gs: [] }; w.tl += tl; w.fs += fs; w.gs.push(g);
  });
  // 사람·해마다 한도 = max(보고서마다 개요 표 차입금의 합, 대출 목록을 한 번씩 더한 합). 모자란 만큼은 새 대출이 처음 나온 보고서에 얹습니다.
  Object.values(byWho).forEach(w => { const extra = Math.max(0, w.fs - w.tl); w.gs.forEach(g => { g.amt = g.tl + (extra && w.fs ? Math.round(extra * g.fs / w.fs) : 0); }); });
  G2.forEach(({ f, es, amt, n: gn }) => {
    if (!amt) return;
    const tot = es.reduce((x, e) => x + (e.amt || 0), 0);
    let left = amt;
    es.forEach((e, i) => {
      const part = i === es.length - 1 ? left : Math.round(tot > 0 ? amt * (e.amt || 0) / tot : amt / es.length);
      left -= part;
      if (part <= 0) return;
      e.loan = part; e.loanT = amt; e.loanN = gn; e.fund = f.total || null; e.lenders = (f.lenders || []).slice(0, 3); loan += part;
    });
  });
  ev.list.forEach(e => { delete e.ns; });
  // 자사주 취득결정·신탁계약 (노란색)
  const trs = ((co && co.trl) || []).filter(t => t.d >= since).map(t => ({ d: t.d, c: 'T', w: t.nm.indexOf('신탁') >= 0 ? '자사주 신탁계약' : '자사주 취득결정', amt: (co.trd && co.trd[t.n] && co.trd[t.n].amt) || null, n: t.n, src: '주요사항보고' }));
  // 거래계획: 2년치(끝난 것은 done 표시. 종목 상세에는 끝나지 않은 것만, 타임라인에는 모두)
  const plans = [], p2 = ctx.ymdShift_(today, -731);
  (co && co.rows || []).forEach(r => {
    const d = r.k === 'plan' && co.docs[r.n] && co.docs[r.n].pl; if (!d) return;
    const m = String(d.per || '').match(/(\d{4})\D{1,3}(\d{1,2})\D{1,3}(\d{1,2})\D*$/);
    const end = m ? m[1] + m[2].padStart(2, '0') + m[3].padStart(2, '0') : '';
    if (r.d < p2) return;
    const done = (end && end < today) || (!end && r.d < ctx.ymdShift_(today, -60));
    plans.push({ done: done || undefined, d: r.d, c: d.c, typ: d.typ, q: d.q, per: d.per, who: d.who && d.who.length ? d.who : [r.f], n: r.n, amt: d.amt || (d.q && (ctx.closeOn_(px, r.d) || last) ? d.q * (ctx.closeOn_(px, r.d) || last) : null), est: !d.amt });
  });
  const months = {}, ml = [];
  trs.forEach(e => { const k = e.d.slice(0, 6); const o = months[k] || (months[k] = { buy: 0, sell: 0, gift: 0 }); o.tr = (o.tr || 0) + (e.amt || 0); o.trn = (o.trn || 0) + 1; });
  ev.list.forEach(e => {
    const k = (e.d || '').slice(0, 6); if (!k || e.c === 'R') return;
    const o = months[k] || (months[k] = { buy: 0, sell: 0, gift: 0 });
    o[e.c === 'B' ? 'buy' : e.c === 'S' ? 'sell' : 'gift'] += e.amt || 0;
  });
  for (let i = 35; i >= 0; i--) {
    const dd = new Date(Date.UTC(+today.slice(0, 4), +today.slice(4, 6) - 1 - i, 1));
    const k = dd.getUTCFullYear() + String(dd.getUTCMonth() + 1).padStart(2, '0');
    ml.push(Object.assign({ m: k, buy: 0, sell: 0, gift: 0 }, months[k] || {}));
  }
  return {
    corp: name, code: sc, cc, mkt, since, ymd: today, months: ml, prices: px,
    events: ev.list.concat(trs).sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : 0)), plans,
    tr: trs.reduce((a, e) => a + (e.amt || 0), 0), trN: trs.length,
    buy: ev.buy, sell: ev.sell, gift: ev.gift, loan, loanLim: Object.values(lim).filter(L => L.amt > 0).sort((a, b) => b.amt - a.amt).slice(0, 4), done: ev.done, all: ev.all,
    ready: !!(co && co.full), at: G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm')
  };
}

/* ---------- 페이지로 내보내기 ---------- */
// 매일 점검용(app/Code.gs dupSuspects_와 같은 규칙): 묶지 못하고 남은 '같은 거래 두 번' 의심 짝
const dayN = d => Date.UTC(+String(d).slice(0, 4), +String(d).slice(4, 6) - 1, +String(d).slice(6, 8)) / 864e5;
const pkey = w => String(w || '').replace(/\s+/g, '').replace(/주식회사|\(주\)|㈜/g, '').toLowerCase();
const ABC = { a: '에이', b: '비', c: '씨', d: '디', e: '이', f: '에프', g: '지', h: '에이치', i: '아이', j: '제이', k: '케이', l: '엘', m: '엠', n: '엔', o: '오', p: '피', q: '큐', r: '알', s: '에스', t: '티', u: '유', v: '브이', w: '더블유', x: '엑스', y: '와이', z: '지' };
const ko = s => pkey(s).replace(/(inc|corp|co|ltd|limited|corporation|holdings?)\.?/g, '').replace(/&/g, '앤').replace(/[.,]/g, '').replace(/[a-z]/g, c => ABC[c]);
const bare = s => pkey(s).replace(/재단법인|사단법인|유한책임회사|유한회사|합자회사|합명회사|\(유한\)|\(유\)|\(재\)|\(사\)|\(합\)/g, '');
const near = (a, b) => { const x = pkey(a), y = pkey(b); if (x === y) return true; if (x && y && bare(a) && bare(a) === bare(b)) return true; { const ka = ko(a), kb = ko(b), sh = ka.length <= kb.length ? ka : kb, lg = sh === ka ? kb : ka; if (sh.length >= 2 && lg.indexOf(sh) === 0 && /주식회사|\(주\)|㈜/.test(a + b)) return true; } const hx = x.replace(/[^가-힣]/g, ''), hy = y.replace(/[^가-힣]/g, ''); if (/[a-z]/.test(x + y) && hx.length >= 2 && hx === hy) return true; if (x && y && /[a-z]/.test(x + y) && ko(a) === ko(b)) return true; if (x && y && Math.min(x.length, y.length) >= 4 && (x.indexOf(y) === 0 || y.indexOf(x) === 0) && /조합|펀드|투자|회사|주식회사|\(주\)|㈜|홀딩스|유한/.test(a + b)) return true; const corp = /주식회사|\(주\)|㈜|조합|펀드|유한/; if (!x || !y || x.length !== y.length || x.length < 3 || (x.length < 5 && !(corp.test(a) && corp.test(b)))) return false; let d = 0; for (let i = 0; i < x.length; i++) if (x[i] !== y[i] && ++d > 1) return false; return true; };
const dupKey = (a, b) => a.c + '|' + Math.abs(a.q) + '|' + [a.n + '@' + a.d, b.n + '@' + b.d].sort().join('|');
let DUPD = {}; // 고른 결과(다른 거래로 고른 짝은 다시 묻지 않음)
function dupPairs(list) {
  const rows = list.filter(e => (e.c === 'B' || e.c === 'S' || e.c === 'G') && e.q), out = [];
  for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
    const a = rows[i], b = rows[j];
    if (a.c !== b.c || a.n === b.n || Math.abs(a.q) !== Math.abs(b.q) || Math.abs(dayN(a.d) - dayN(b.d)) > 7) continue;
    if (a.c !== 'G' && a.p && b.p && Math.abs(a.p - b.p) > a.p * 0.01) continue;
    if (a.c !== 'G' && !near(a.w, b.w) && !(Math.abs(a.q) >= 10000 && a.p && b.p)) continue;
    if (!near(a.w, b.w) && a.src === '소유보고' && b.src === '소유보고') continue;
    if (DUPD[dupKey(a, b)]) continue;
    out.push([a, b]);
  }
  return out;
}
let DBG = []; try { DBG = readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'debug.txt'), 'utf8').split(/\s+/).filter(Boolean); } catch (e) {}
export function exportSearch(site) {
  try { DUPD = (JSON.parse(readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'fix', 'fix.json'), 'utf8')).dup) || {}; } catch (e) { DUPD = {}; }
  const meta = rj(path.join(DIR, 'meta.json'), null);
  const dst = path.join(site, 'data', 's');
  mkdirSync(dst, { recursive: true });
  if (existsSync(OUT)) cpSync(OUT, dst, { recursive: true });
  const have = new Set(existsSync(OUT) ? readdirSync(OUT).map(f => f.replace('.json', '')) : []);
  const list = ((meta && meta.list) || []).filter(x => have.has(x[0])).map(x => [x[2], x[0], x[3], meta.built[x[1]] ? 1 : 0, x[4] || 0]);
  const ds = rj(path.join(DIR, 'desc.json'), {}), dout = {};
  Object.keys(ds).forEach(sc => { if (ds[sc][1]) dout[sc] = ds[sc][1]; });
  wj(path.join(dst, 'desc.json'), dout);
  // runner/debug.txt 종목: 고강도 계산에 쓰는 1년 합계를 찍어 봅니다(화면 계산과 같은 방식).
  try {
    const dbg = existsSync(new URL('./debug.txt', import.meta.url)) ? readFileSync(new URL('./debug.txt', import.meta.url), 'utf8') : '';
    dbg.split(/\s+/).filter(Boolean).forEach(sc => {
      const f = path.join(OUT, sc + '.json'); if (!existsSync(f)) return console.log('[검색 debug]', sc, '파일 없음');
      const raw = readFileSync(f, 'utf8'), o = JSON.parse(raw), x = ((meta && meta.list) || []).find(y => y[0] === sc);
      console.log('[검색 debug 파일]', sc, raw.length, 'bytes', existsSync(path.join(dst, sc + '.json')) ? '사이트에 있음' : '사이트에 없음', Object.keys(o).join(','));
      const t = d => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)), y1 = t(o.ymd) - 365 * 86400000;
      const one = { buy: 0, gift: 0 }, per = {};
      (o.events || []).forEach(e => { if (!e.d || t(e.d) < y1) return; if (e.c === 'B') { one.buy += e.amt || 0; per[e.w] = (per[e.w] || 0) + (e.amt || 0); } else if (e.c === 'G') one.gift += e.amt || 0; });
      console.log('[검색 debug]', sc, x && x[2], 'ymd', o.ymd, 'ready', o.ready, 'cap억', x && x[4], 'buy', Math.round(one.buy), 'gift', Math.round(one.gift), 'per', JSON.stringify(per));
      (o.events || []).filter(e => e.d && (e.c === 'G' || t(e.d) >= y1 - 200 * 86400000) && e.c !== 'R').slice(0, 40).forEach(e => console.log('[검색 debug ev]', e.d, e.c, e.w, e.q, e.p, Math.round(e.amt || 0), e.est ? 'est' : '', e.src, e.n));
      console.log('[검색 debug plan]', sc, (o.plans || []).map(p => p.d + ':' + p.typ + ':' + p.per + ':' + (p.who || []).join('/') + (p.done ? ':끝남' : '')).join(' | ') || '없음');
      const px = o.prices || [], close = d => { let v = null; for (const p of px) { if (p[0] <= d) v = p; else break; } return v; };
      const last = px[px.length - 1];
      console.log('[검색 debug px]', sc, 'last', JSON.stringify(last), 'shares≈', last && x && x[4] ? Math.round(x[4] * 1e8 / last[1]) : null, (o.events || []).filter(e => e.c === 'G').map(e => e.d + ':' + JSON.stringify(close(e.d))).join(' '));
    });
  } catch (e) { console.log('[검색 debug] 오류', e.message); }
  ['066570', '005930'].forEach(sc => { const x = ((meta && meta.list) || []).find(y => y[0] === sc); console.log('[검색] 목록 확인', sc, x ? x[2] : '목록에 없음', have.has(sc) ? '파일 있음' : '파일 없음', dout[sc] ? '개요 있음' : '개요 없음'); });
  console.log('[검색] 기업개요 받은 종목', Object.keys(dout).length);
  // 기간 보기(6개월·1년·2년): 모든 종목의 최근 2년 매수·증여 거래를 한 파일로(차입금이 붙은 매수 포함)
  try {
    const metaL = (meta && meta.list) || [], byCode = {}; metaL.forEach(x => { byCode[x[0]] = x; });
    const stocks = {}, ev = []; let today = '', from = '';
    for (const sc of have) {
      const o = rj(path.join(OUT, sc + '.json'), null); if (!o || !o.events) continue;
      if (!today || o.ymd > today) today = o.ymd;
      const x = byCode[sc] || [], px = o.prices || [], last = px.length ? px[px.length - 1][1] : null;
      const cap = x[4] ? x[4] * 1e8 : null, shares = cap && last ? Math.round(cap / last) : null;
      let k = 0;
      const cut = (() => { const d = new Date(Date.UTC(+o.ymd.slice(0, 4), +o.ymd.slice(4, 6) - 1, +o.ymd.slice(6, 8)) - 731 * 86400000); return d.toISOString().slice(0, 10).replace(/-/g, ''); })();
      o.events.forEach(e => {
        if ((e.c !== 'B' && e.c !== 'G') || !e.d || e.d < cut) return;
        ev.push([sc, e.d, e.c, e.w || '', e.q || 0, Math.round(e.amt || 0), e.est ? 1 : 0, e.loan || 0, e.n || '']); k++;
      });
      if (k) stocks[sc] = [o.corp, o.mkt || '', shares, cap, o.ready ? 1 : 0, o.cc || ''];
    }
    if (today) { const d = new Date(Date.UTC(+today.slice(0, 4), +today.slice(4, 6) - 1, +today.slice(6, 8)) - 731 * 86400000); from = d.toISOString().slice(0, 10).replace(/-/g, ''); }
    // 차입금 점검: 차입금이 붙은 매수는 그 사람 이름이 취득자금 표(per)에 차입금과 함께 있어야 합니다.
    try {
      let tagged = 0, bad = 0, old = 0, multi = 0, pbad = 0, dup = 0; const dupList = []; const co2s = {};
      const ctx0ok = (f, w) => (f.per || []).some(p => p.loan && (pk(p.w).includes(pk(w)) || pk(w).includes(pk(p.w)))) || (f.loans || []).some(l => pk(l.b).replace(/^\(유\)/, '').length && (pk(l.b).replace(/^\(유\)/, '').includes(pk(w).replace(/^\(유\)/, '')) || pk(w).replace(/^\(유\)/, '').includes(pk(l.b).replace(/^\(유\)/, '')))); const pk = x => String(x || '').replace(/\s+/g, '').replace(/주식회사|\(주\)|㈜/g, '').toLowerCase();
      for (const sc of have) {
        const o = rj(path.join(OUT, sc + '.json'), null); if (!o || !o.cc) continue;
        const co2 = rj(path.join(CO, o.cc + '.json'), null); if (!co2) continue; co2s[o.cc] = co2;
        // 같은 거래 두 번 점검: 묶지 못하고 남은 짝(수량 같고 7일 안, 다른 공시)
        if (DBG.includes(sc)) dupPairs(o.events || []).slice(0, 6).forEach(([a, b]) => [a, b].forEach(e => { const d = co2.docs[e.n]; const r = (co2.rows || []).find(r => r.n === e.n); console.log('[중복 추적]', sc, e.c, e.d, e.w, e.q, e.n, 'row', JSON.stringify(r || null), 'doc', JSON.stringify(d ? { t: d.t, v: d.v, l: (d.l || []).slice(0, 8) } : null).slice(0, 500)); }));
        dupPairs(o.events || []).forEach(([a, b]) => { const pick = e => ({ d: e.d, w: e.w || '', q: Math.abs(e.q), p: e.p || null, src: e.src || '', n: e.n || '' });
          // 추천: 같은 날 낸 공시 둘이 1만주 넘게 같은 수량·같은 단가면 '같은 거래'일 가능성이 높음(회사 이름이 바뀐 경우 등)
          const rec = String(a.n).slice(0, 8) === String(b.n).slice(0, 8) && Math.abs(a.q) >= 10000 && a.p && b.p && Math.abs(a.p - b.p) <= a.p * 0.005;
          dupList.push({ k: dupKey(a, b), sc, corp: o.corp || (stocks[sc] || [])[0] || sc, c: a.c, a: pick(a), b: pick(b), rec: rec ? 1 : undefined }); });
        dupPairs(o.events || []).forEach(([a, b]) => { dup++; if (dup <= 25) console.log('[중복 의심]', (stocks[sc] || [])[0] || sc, a.c, a.d, a.w, a.q, a.src, a.n, '↔', b.d, b.w, b.q, b.src, b.n); });
        (o.events || []).forEach(e => {
          if (e.pbad) { pbad++; if (pbad <= 8) console.log('[단가 점검] 종가와 60배 넘게 다름', (stocks[sc] || [])[0], e.d, e.w, '원문 단가', e.pbad, e.n); }
          if (!e.loan) return; tagged++;
          const d = co2.docs[e.loanN || e.n]; const per = d && d.f && d.f.per;
          if (per && !ctx0ok(d.f, e.w)) { bad++; if (bad <= 5) console.log('[차입금 점검] 사람 불일치', sc, e.d, e.w, e.loanN || e.n, JSON.stringify((d && d.f && d.f.per || []).map(p => [p.w, p.loan])).slice(0, 160), JSON.stringify((d && d.f && d.f.loans || []).map(l => [l.b, l.amt])).slice(0, 160)); }
          if (!d || !d.f || d.f.lv !== 2) old++;
          if (/^(엠게임|카카오게임즈|에이엘티|슈프리마에이치큐|윈스테크넷|우림피티에스)$/.test((stocks[sc] || [])[0] || '')) console.log('[차입금 예시]', (stocks[sc] || [])[0], e.d, e.w, Math.round(e.amt || 0), '차입', e.loan, '/', e.loanT || e.loan, e.n);
        });
      }
      Object.values(co2s).forEach(c => Object.values(c.docs || {}).forEach(d => { if (d && d.f && d.f.per && d.f.per.length > 1 && d.f.loan) multi++; }));
      console.log('[차입금 점검] 차입금 붙은 매수', tagged, '건 · 사람 불일치', bad, '건 · 예전 해석(다시 읽기 전)', old, '건 · 취득자금 표에 여러 사람 있는 보고서', multi, '건');
      console.log('[단가 점검] 원문 단가가 그날 종가와 60배 넘게 달라 종가로 추정한 거래', pbad, '건');
      console.log('[중복 의심] 같은 수량·7일 안·다른 공시인데 따로 센 거래 짝', dup, '건');
      dupList.sort((x, y) => (y.rec ? 1 : 0) - (x.rec ? 1 : 0) || (x.a.d < y.a.d ? 1 : -1));
      wj(path.join(dst, 'dups.json'), { ymd: today, n: dupList.length, list: dupList.slice(0, 1500) });
    } catch (e) { console.log('[차입금 점검] 오류', e.message); }
    wj(path.join(dst, 'period.json'), { ymd: today, from, ready: list.filter(x => x[3]).length, total: metaL.length, stocks, ev });
    console.log('[기간 보기] 종목', Object.keys(stocks).length, '거래', ev.length, '크기', Math.round(readFileSync(path.join(dst, 'period.json')).length / 1024) + 'KB');
  } catch (e) { console.log('[기간 보기] 오류', e.message); }
  wj(path.join(dst, 'list.json'), { at: meta && meta.at, total: ((meta && meta.list) || []).length, ready: list.filter(x => x[3]).length, list });
  return list.length;
}
