// 거시지표: 시장 전체 12개월 선행(12MF) EPS 3개월 상향 종목 비율 (Revision Breadth)
// 자료: 네이버 기업분석(FnGuide 제공) '컨센서스 추이'
//  - c1050001_data.aspx?flag=3 : 종목의 컨센서스 결산연월 목록
//  - c1050001_data.aspx?flag=4 : 결산연월 하나의 EPS 컨센서스 (전일·1주전·1개월전·3개월전·1년전)
//  - cF5002.aspx               : 결산연월 하나의 월말 EPS 컨센서스 추이(약 1년) → 지난 값 채우기(월말)
// 12MF EPS = 다음 결산 EPS × (남은 달/12) + 그다음 결산 EPS × (지난 달/12)
// 상향 = 오늘 12MF EPS > 3개월 전 12MF EPS. 비율 = 상향 종목 수 ÷ 컨센서스 있는 종목 수.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import * as G from './shim.mjs';

const DIR = path.join(G.STORE, 'breadth');
const F = path.join(DIR, 'state.json');
const BASE = 'https://navercomp.wisereport.co.kr';
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36', Referer: BASE + '/' };
const log = (...a) => console.log('[거시]', ...a);
const rj = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch (e) { return d; } };

async function getJ(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
      if (r.ok) { const t = await r.text(); try { return JSON.parse(t); } catch (e) { return null; } }
    } catch (e) {}
    await new Promise(res => setTimeout(res, 500));
  }
  throw new Error('fetch 실패 ' + url);
}

// 날짜 계산 (YYYYMMDD 문자열)
const ymdOf = d => d.toISOString().slice(0, 10).replace(/-/g, '');
const toD = s => new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +(s.slice(6, 8) || 1)));
const monthEnd = yymm => ymdOf(new Date(Date.UTC(+yymm.slice(0, 4), +yymm.slice(4, 6), 0)));
const minus3m = s => { const d = toD(s); const e = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 3, 1)); const last = new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth() + 1, 0)).getUTCDate(); e.setUTCDate(Math.min(d.getUTCDate(), last)); return ymdOf(e); };
const monthsBetween = (a, b) => (toD(b) - toD(a)) / 86400000 / 30.4375;

// 기준일 date에서 쓸 두 결산연월과 그 비중. fys: 결산연월 목록(오름차순)
function pair(fys, date) {
  const i = fys.findIndex(y => monthEnd(y) >= date);
  if (i < 0) return null;
  const f1 = fys[i], f2 = fys[i + 1] || null;
  const prevEnd = i > 0 ? monthEnd(fys[i - 1]) : monthEnd(String(+f1.slice(0, 4) - 1) + f1.slice(4));
  const w2 = Math.max(0, Math.min(1, monthsBetween(prevEnd, date) / 12));
  return { f1, f2, w1: 1 - w2, w2 };
}
function mf(p, val) { // val(fy) → 숫자 또는 null
  if (!p) return null;
  const a = val(p.f1); if (a == null) return null;
  if (p.w2 < 0.001) return a;
  const b = p.f2 ? val(p.f2) : null;
  if (b == null) return null;
  return a * p.w1 + b * p.w2;
}

export async function breadthStep(deadline, list) {
  mkdirSync(DIR, { recursive: true });
  const S = rj(F, {}); S.fy = S.fy || {}; S.daily = S.daily || {}; S.monthly = S.monthly || {}; S.ser = S.ser || {}; S.nocon = S.nocon || {};
  const save = () => writeFileSync(F, JSON.stringify(S));
  const codes = (list || []).map(x => x[0]);
  if (!codes.length) return log('종목 목록 없음');
  const today = ymdOf(new Date(Date.now() + 9 * 3600000));
  // 오늘 자료의 기준일(DT): 삼성전자 컨센서스로 확인
  let dt;
  try { const j = await getJ(`${BASE}/company/ajax/c1050001_data.aspx?flag=4&cmp_cd=005930&finGubun=MAIN&frq=0&sDT=${today}&yymm=${today.slice(0, 4)}12&acc_cd=122700&chartType=svg`); dt = j && j.JsonData && j.JsonData[0] && j.JsonData[0].DT; } catch (e) { return log('기준일 확인 실패', e.message); }
  if (!dt) return log('기준일 없음');
  if (!S.cur || S.cur.dt !== dt) { if (S.cur && S.cur.dt) fin(S, true); S.cur = { dt, res: {} }; }
  const work = async sc => {
    // 결산연월 목록(30일마다 다시)
    let fy = S.fy[sc];
    if (!fy || fy.at < ymdOf(new Date(toD(today) - 30 * 86400000))) {
      const j = await getJ(`${BASE}/company/ajax/c1050001_data.aspx?flag=3&cmp_cd=${sc}&finGubun=MAIN&frq=0&sDT=${today}&chartType=svg`);
      fy = S.fy[sc] = { at: today, l: ((j && j.JsonData) || []).map(x => x.YYMM).filter(Boolean).sort() };
    }
    const fys = fy.l; if (!fys.length) return null;
    const pNow = pair(fys, dt), p3 = pair(fys, minus3m(dt));
    if (!pNow || !p3) return null;
    const need = [...new Set([pNow.f1, pNow.f2, p3.f1, p3.f2].filter(Boolean))];
    const eps = {};
    for (const y of need) {
      const j = await getJ(`${BASE}/company/ajax/c1050001_data.aspx?flag=4&cmp_cd=${sc}&finGubun=MAIN&frq=0&sDT=${dt}&yymm=${y}&acc_cd=122700&chartType=svg`);
      const r = ((j && j.JsonData) || []).find(x => x.ACC_CD === '312000');
      eps[y] = r ? { now: r.VAL1, m3: r.VAL4 } : null;
      if (y === pNow.f1 && (!r || r.VAL1 == null)) return null; // 컨센서스 없음
    }
    const now = mf(pNow, y => (eps[y] ? eps[y].now : null)), then = mf(p3, y => (eps[y] ? eps[y].m3 : null));
    if (now == null || then == null || !then) return null;
    return { u: now > then ? 1 : 0, now: +now.toFixed(2), then: +then.toFixed(2) };
  };
  // 1) 오늘 기준일 스냅샷 (컨센서스 없는 종목은 30일 동안 건너뜀)
  const todo = codes.filter(sc => !(sc in S.cur.res) && !(S.nocon[sc] && S.nocon[sc] > ymdOf(new Date(toD(today) - 30 * 86400000))));
  let i = 0, done = 0, fail = 0;
  const runPool = async (items, fn, conc) => {
    let k = 0;
    await Promise.all(Array.from({ length: conc }, async () => {
      while (k < items.length && Date.now() < deadline) { const x = items[k++]; try { await fn(x); } catch (e) { fail++; } }
    }));
  };
  await runPool(todo, async sc => {
    const r = await work(sc); done++;
    if (r) S.cur.res[sc] = r; else { S.cur.res[sc] = null; S.nocon[sc] = today; }
    if (++i % 200 === 0) save();
  }, 6);
  const left = codes.filter(sc => !(sc in S.cur.res) && !(S.nocon[sc] && S.nocon[sc] > ymdOf(new Date(toD(today) - 30 * 86400000)))).length;
  fin(S, left === 0);
  log(`기준일 ${dt} · 이번에 ${done}종목 · 실패 ${fail} · 남은 ${left} · 컨센서스 있는 종목 ${Object.values(S.cur.res).filter(Boolean).length}`, S.daily[dt] ? `· 상향 비율 ${S.daily[dt].pct}%` : '', JSON.stringify(S.cur.res['005930'] || null));
  save();
  // 2) 지난 값(월말) 채우기: 컨센서스 있는 종목의 결산연월별 월말 추이
  if (left === 0 && Date.now() < deadline - 20000) {
    const have = Object.keys(S.cur.res).filter(sc => S.cur.res[sc] && !S.ser[sc]);
    await runPool(have, async sc => {
      const fys = (S.fy[sc] && S.fy[sc].l) || [];
      const o = {};
      for (const y of fys.filter(y => y >= String(+today.slice(0, 4) - 2) && y <= String(+today.slice(0, 4) + 1) + '12')) {
        const j = await getJ(`${BASE}/company/ajax/cF5002.aspx?cmp_cd=${sc}&dt=${dt}&yymm=${y}&frq=Y&acc_cd=122700&fingubun=MAIN&chartType=svg`);
        try { const c = JSON.parse(j.chart1); o[y] = { c: c.categories.map(s => s.replace(/\//g, '').slice(0, 6)), a: c.avg }; } catch (e) {}
      }
      S.ser[sc] = o;
    }, 6);
    monthly(S);
    log(`월말 추이 받은 종목 ${Object.keys(S.ser).length} · 월별 값 ${Object.keys(S.monthly).length}개`, JSON.stringify(Object.entries(S.monthly).slice(-6)));
    save();
  }
}

function fin(S, all) {
  const r = Object.values(S.cur.res).filter(Boolean);
  if (!r.length) return;
  const up = r.filter(x => x.u).length;
  S.daily[S.cur.dt] = { up, n: r.length, pct: +(up / r.length * 100).toFixed(2), part: all ? undefined : 1 };
}

function monthly(S) {
  const val = (ser, y, ym) => { const s = ser[y]; if (!s) return null; const i = s.c.lastIndexOf(ym); return i >= 0 && s.a[i] != null ? s.a[i] : null; };
  const yms = new Set();
  Object.values(S.ser).forEach(o => Object.values(o).forEach(s => s.c.forEach(c => yms.add(c))));
  const out = {};
  [...yms].sort().forEach(ym => {
    const d = monthEnd(ym), d3 = minus3m(d), ym3 = d3.slice(0, 6);
    let up = 0, n = 0;
    Object.keys(S.ser).forEach(sc => {
      const fys = (S.fy[sc] && S.fy[sc].l) || [], ser = S.ser[sc];
      const now = mf(pair(fys, d), y => val(ser, y, ym)), then = mf(pair(fys, d3), y => val(ser, y, ym3));
      if (now == null || then == null || !then) return;
      n++; if (now > then) up++;
    });
    if (n >= 50) out[ym] = { up, n, pct: +(up / n * 100).toFixed(2) };
  });
  S.monthly = out;
}

export function exportBreadth(site) {
  const S = rj(F, null); if (!S) return 0;
  const dst = path.join(site, 'data', 'macro'); mkdirSync(dst, { recursive: true });
  const daily = Object.keys(S.daily || {}).sort().map(d => [d, S.daily[d].pct, S.daily[d].n, S.daily[d].part ? 1 : 0]);
  const monthly = Object.keys(S.monthly || {}).sort().map(m => [m, S.monthly[m].pct, S.monthly[m].n]);
  writeFileSync(path.join(dst, 'breadth.json'), JSON.stringify({ daily, monthly, at: S.cur && S.cur.dt }));
  return daily.length;
}
