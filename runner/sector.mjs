// 당일 업종(섹터) 등락률과 업종별 종목 등락률: 네이버 금융 업종 시세 화면. OpenDART는 쓰지 않음.
//  - sise_group.naver?type=upjong                 : 업종 목록과 업종 등락률
//  - sise_group_detail.naver?type=upjong&no=번호  : 업종에 든 종목의 현재가·등락률·거래대금
// 거래일은 삼성전자 일봉의 마지막 날짜로 정합니다(휴장일에는 직전 거래일 값이 그대로 남아 있어요).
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

const strip = h => String(h).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const num = s => { const m = strip(s).replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? Number(m[0]) : null; };
// 등락률 칸: "+2.11%" / "-0.50%". 부호가 없으면 색 표시(nv01 파랑=하락)로 판단
function rate(cell) {
  const t = strip(cell).replace(/,/g, ''); const m = t.match(/([+\-]?)\s*(\d+(?:\.\d+)?)\s*%/); if (!m) return null;
  let v = Number(m[2]); if (m[1] === '-' || (!m[1] && /nv01|down|하락/.test(cell))) v = -v; return v;
}

export function parseGroups(html) {
  const out = [];
  for (const tr of String(html).split(/<tr[\s>]/i).slice(1)) {
    const a = tr.match(/sise_group_detail\.naver\?type=upjong&(?:amp;)?no=(\d+)"[^>]*>([^<]+)</); if (!a) continue;
    const tds = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(x => x[1]);
    const r = tds.map(rate).find(v => v != null);
    const n = tds.slice(2).map(num);
    out.push({ no: a[1], nm: strip(a[2]), r: r == null ? 0 : r, n: n[0] || 0, up: n[1] || 0, fl: n[2] || 0, dn: n[3] || 0 });
  }
  return out;
}

// 종목 줄: [코드, 이름, 현재가, 등락률, 거래대금(백만원)]
export function parseDetail(html) {
  const out = [];
  for (const tr of String(html).split(/<tr[\s>]/i).slice(1)) {
    const a = tr.match(/\/item\/main\.naver\?code=(\d{6})"[^>]*>([^<]+)</); if (!a) continue;
    const tds = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(x => x[1]);
    if (tds.length < 4) continue;
    const r = rate(tds[3]);
    out.push([a[1], strip(a[2]), num(tds[1]), r == null ? 0 : r, tds.length > 7 ? num(tds[7]) : null]);
  }
  return out;
}

async function tradeDay() {
  const now = G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd');
  const from = G.Utilities.formatDate(new Date(Date.now() - 15 * 86400000), 'Asia/Seoul', 'yyyyMMdd');
  const t = await getText(`https://api.finance.naver.com/siseJson.naver?symbol=005930&requestType=1&startTime=${from}&endTime=${now}&timeframe=day`, 'utf-8');
  const ds = t ? [...t.matchAll(/"(\d{8})"/g)].map(m => m[1]) : [];
  return ds.length ? ds[ds.length - 1] : null;
}

export async function sectorStep(deadline) {
  mkdirSync(DIR, { recursive: true });
  const kst = G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd HHmm u').split(' ');
  const hm = Number(kst[1]), dow = Number(kst[2]);
  const td = await tradeDay();
  if (!td) { log('거래일을 못 읽어 건너뜀'); return; }
  const prev = rj(path.join(DIR, td + '.json'), null);
  // 장 마감(15:30) 뒤 정리된 값을 이미 받았으면, 다음 거래일 장이 열릴 때까지 다시 받지 않음
  const open = dow <= 5 && td === kst[0] && hm >= 900 && hm <= 1600;
  if (prev && prev.fin && !open) { log(td, '마감 값 있음'); return; }
  const g = await getText(BASE + '/sise/sise_group.naver?type=upjong');
  const groups = g ? parseGroups(g) : [];
  if (!groups.length) {
    const k = g ? g.indexOf('upjong') : -1;
    log('업종 목록을 못 읽음', g ? `길이 ${g.length}` : '응답 없음', g ? JSON.stringify(g.slice(Math.max(0, k - 300), k + 600)) : '', g ? JSON.stringify(g.slice(0, 300)) : '');
    return;
  }
  let i = 0, miss = 0;
  const work = async () => {
    while (i < groups.length && Date.now() < deadline) {
      const x = groups[i++];
      const h = await getText(`${BASE}/sise/sise_group_detail.naver?type=upjong&no=${x.no}`);
      x.s = h ? parseDetail(h) : [];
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

// 종목 수급: 네이버 종목 '외국인·기관' 화면(frgn.naver)의 그날 기관·외국인 순매매 수량. 장 마감 뒤에 그날 줄이 생겨요.
// 줄: 날짜, 종가, 전일비, 등락률, 거래량, 기관 순매매량, 외국인 순매매량, 외국인 보유주수, 보유율
export function parseFrgn(html, ymd) {
  const want = ymd.slice(0, 4) + '.' + ymd.slice(4, 6) + '.' + ymd.slice(6, 8);
  for (const tr of String(html).split(/<tr[\s>]/i).slice(1)) {
    const tds = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(x => strip(x[1]));
    if (tds.length < 7 || tds[0] !== want) continue;
    const v = t => { const m = String(t).replace(/,/g, '').match(/[+\-]?\d+/); return m ? Number(m[0]) : null; };
    const inst = v(tds[5]), frgn = v(tds[6]);
    if (inst == null || frgn == null) return null;
    return [inst, frgn];
  }
  return null;
}

export async function supplyStep(deadline) {
  if (!existsSync(DIR)) return;
  const fs = readdirSync(DIR).filter(f => /^\d{8}\.json$/.test(f)).sort();
  if (!fs.length) return;
  const f = path.join(DIR, fs[fs.length - 1]), j = rj(f, null); if (!j) return;
  const kst = G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd HHmm').split(' ');
  // 그날 확정 수급은 장 마감 뒤(16시 넘어서)부터 받습니다.
  if (j.d === kst[0] && Number(kst[1]) < 1600) return;
  j.q = j.q || {};
  const todo = []; (j.g || []).forEach(x => (x.s || []).forEach(s => { if (!j.q[s[0]]) todo.push(s[0]); }));
  if (!todo.length) return;
  let i = 0, got = 0, none = 0;
  const work = async () => {
    while (i < todo.length && Date.now() < deadline) {
      const c = todo[i++];
      const h = await getText(`${BASE}/item/frgn.naver?code=${c}`);
      const r = h ? parseFrgn(h, j.d) : null;
      if (r) { j.q[c] = r; got++; } else none++;
    }
  };
  await Promise.all(Array.from({ length: 6 }, work));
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
