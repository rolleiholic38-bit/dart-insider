// 당일 업종(섹터) 등락률, 업종별 종목 등락률, 종목 투자자별 순매수: 네이버 증권. OpenDART는 쓰지 않음.
// 거래일은 종목 체결 시각(없으면 삼성전자 일봉의 마지막 날짜)으로 정합니다(휴장일에는 직전 거래일 값이 그대로 남아 있어요).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import * as G from './shim.mjs';

const DIR = path.join(G.STORE, 'sector');
const BASE = 'https://finance.naver.com';
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36', Referer: BASE + '/' };
const log = (...a) => console.log('[섹터]', ...a);
const rj = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch (e) { return d; } };

async function getText(url, enc = 'euc-kr', tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
      if (r.ok) return new TextDecoder(enc).decode(await r.arrayBuffer());
      if (i === tries - 1) log('HTTP', r.status, url);
    } catch (e) { if (i === tries - 1) log('받기 오류', e.message, url); }
    await new Promise(res => setTimeout(res, 600));
  }
  return null;
}

// 네이버 증권 모바일 자료(JSON). 예전 PC 화면(finance.naver.com/sise)은 2026년 12월 새 증권 화면으로 넘어가 표가 없어졌어요.
//  - m.stock.naver.com/api/stocks/industry?page=1&pageSize=100     : 업종 목록(등락률, 상승·하락 수)
//  - m.stock.naver.com/api/stocks/industry/번호?page=N&pageSize=100 : 업종 안 종목
//  - m.stock.naver.com/api/stock/코드/trend?pageSize=1               : 그날 외국인·기관·개인 순매수 수량
const MB = 'https://m.stock.naver.com/api';
const n0 = v => { if (v == null) return null; const t = String(v).replace(/,/g, '').trim(); if (!/^[+\-]?\d+(\.\d+)?$/.test(t)) return null; return Number(t); };
const down = o => { const c = o && o.compareToPreviousPrice && String(o.compareToPreviousPrice.code); return c === '4' || c === '5'; };

export function parseGroups(j) {
  return ((j && j.groups) || []).map(g => ({ no: String(g.no), nm: String(g.name || ''), r: n0(g.changeRate) || 0, n: g.totalCount || 0, up: g.riseCount || 0, fl: g.steadyCount || 0, dn: g.fallCount || 0 }));
}

// 종목 줄: [코드, 이름, 현재가, 등락률, 거래대금(백만원)]
export function parseDetail(j) {
  return ((j && j.stocks) || []).filter(s => s.itemCode).map(s => {
    let r = n0(s.fluctuationsRatio) || 0; if (down(s) && r > 0) r = -r;
    return [String(s.itemCode), String(s.stockName || ''), n0(s.closePrice), r, n0(s.accumulatedTradingValue)];
  });
}
const tradedOn = j => { const s = ((j && j.stocks) || []).map(x => String(x.localTradedAt || '').slice(0, 10).replace(/-/g, '')).filter(x => /^\d{8}$/.test(x)).sort(); return s[s.length - 1] || null; };

// 그날 [기관, 외국인, 개인] 순매수 수량. 그날 줄이 없으면 null
export function parseTrend(j, ymd) {
  const r = (Array.isArray(j) ? j : []).find(x => String(x.bizdate) === ymd); if (!r) return null;
  const v = [n0(r.organPureBuyQuant), n0(r.foreignerPureBuyQuant), n0(r.individualPureBuyQuant)];
  return v[0] == null || v[1] == null ? null : v.map(x => x || 0);
}

async function getJ(url) { const t = await getText(url, 'utf-8'); try { return t ? JSON.parse(t) : null; } catch (e) { return null; } }

export async function sectorStep(deadline) {
  mkdirSync(DIR, { recursive: true });
  const kst = G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd HHmm u').split(' ');
  const hm = Number(kst[1]), dow = Number(kst[2]);
  const gj = await getJ(MB + '/stocks/industry?page=1&pageSize=100');
  const groups = parseGroups(gj);
  if (!groups.length) { log('업종 목록을 못 읽음', gj ? JSON.stringify(gj).slice(0, 300) : '응답 없음'); return; }
  // 거래일: 첫 업종 종목의 체결 시각(휴장일에는 직전 거래일)
  const first = await getJ(`${MB}/stocks/industry/${groups[0].no}?page=1&pageSize=100`);
  const td = tradedOn(first) || await tradeDay();
  if (!td) { log('거래일을 못 읽어 건너뜀'); return; }
  const prev = rj(path.join(DIR, td + '.json'), null);
  // 장 마감 뒤 정리된 값을 이미 받았으면, 다음 거래일 장이 열릴 때까지 다시 받지 않음
  const open = dow <= 5 && td === kst[0] && hm >= 850 && hm <= 1600;
  if (prev && prev.fin && !open) { log(td, '마감 값 있음'); return; }
  let i = 0, miss = 0;
  const work = async () => {
    while (i < groups.length && Date.now() < deadline) {
      const x = groups[i++]; x.s = [];
      for (let pg = 1; pg <= 5; pg++) {
        const j = pg === 1 && x === groups[0] && first ? first : await getJ(`${MB}/stocks/industry/${x.no}?page=${pg}&pageSize=100`);
        const rows = parseDetail(j); x.s.push(...rows);
        if (rows.length < 100 || x.s.length >= ((j && j.totalCount) || x.n || 0)) break;
      }
      if (!x.s.length) { miss++; if (prev) { const o = (prev.g || []).find(p => p.no === x.no); if (o) x.s = o.s; } }
      x.s.sort((a, b) => b[3] - a[3]);
    }
  };
  await Promise.all(Array.from({ length: 6 }, work));
  const fin = td !== kst[0] || hm > 1600 || dow > 5;
  const out = { d: td, at: kst[0] + kst[1], fin, g: groups.sort((a, b) => b.r - a.r), q: (prev && prev.q) || {} };
  writeFileSync(path.join(DIR, td + '.json'), JSON.stringify(out));
  log(td, `업종 ${groups.length}개, 종목 ${groups.reduce((a, x) => a + (x.s || []).length, 0)}개, 못 읽은 업종 ${miss}`, fin ? '마감' : '장중',
    '상위', groups.slice(0, 3).map(x => `${x.nm} ${x.r}%`).join(', '));
}

export async function supplyStep(deadline) {
  if (!existsSync(DIR)) return;
  const fs = readdirSync(DIR).filter(f => /^\d{8}\.json$/.test(f)).sort();
  if (!fs.length) return;
  const f = path.join(DIR, fs[fs.length - 1]), j = rj(f, null); if (!j) return;
  const kst = G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd HHmm').split(' ');
  // 그날 투자자별 순매수는 장 마감 뒤(18시 넘어서) 확정된 값으로 받습니다.
  if (j.d === kst[0] && Number(kst[1]) < 1800) return;
  j.q = j.q || {};
  const todo = []; (j.g || []).forEach(x => (x.s || []).forEach(s => { if (!j.q[s[0]]) todo.push(s[0]); }));
  if (!todo.length) return;
  let i = 0, got = 0, none = 0;
  const work = async () => {
    while (i < todo.length && Date.now() < deadline) {
      const c = todo[i++];
      const r = parseTrend(await getJ(`${MB}/stock/${c}/trend?pageSize=3`), j.d);
      if (r) { j.q[c] = r; got++; } else none++;
    }
  };
  await Promise.all(Array.from({ length: 8 }, work));
  writeFileSync(f, JSON.stringify(j));
  log(j.d, `수급 새로 ${got}종목, 그날 줄 없음 ${none}, 남은 것 ${Math.max(0, todo.length - i)}, 모두 ${Object.keys(j.q).length}종목`);
}

export function exportSector(site) {
  if (!existsSync(DIR)) return [];
  const ds = readdirSync(DIR).filter(f => /^\d{8}\.json$/.test(f)).sort().slice(-30);
  const o = path.join(site, 'data/sector'); mkdirSync(o, { recursive: true });
  ds.forEach(f => copyFileSync(path.join(DIR, f), path.join(o, f)));
  const list = ds.map(f => f.slice(0, 8));
  writeFileSync(path.join(o, 'index.json'), JSON.stringify(list));
  return list.slice(-3);
}
