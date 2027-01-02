// 종목 화면의 '최근 공시'와 '최근 뉴스'
//  - 공시: OpenDART 공시검색(list.json)을 날짜마다 전 종목으로 받아(회사 지정 없이) 종목별로 나눕니다. 최근 6개월.
//  - 뉴스: 네이버 증권 종목 뉴스. 휴대폰 브라우저에서는 바로 못 받아서(다른 사이트 요청 막힘) 업데이트 때 받아 둡니다.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import * as G from './shim.mjs';

const DD = path.join(G.STORE, 'dis'), ND = path.join(G.STORE, 'news');
const rj = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch (e) { return d; } };
const kst = (d = new Date(), f = 'yyyyMMdd') => G.Utilities.formatDate(d, 'Asia/Seoul', f);
const DAYS = 183; // 6개월

// OpenDART 공시검색 한 줄 → [종목코드, 접수번호, 보고서명, 제출인, 접수일]
export function disRow(x) { return x && x.stock_code ? [String(x.stock_code), String(x.rcept_no), String(x.report_nm || '').replace(/\s+/g, ' ').trim(), String(x.flr_nm || ''), String(x.rcept_dt || '')] : null; }

export function disStep(ctx, deadline) {
  mkdirSync(DD, { recursive: true });
  const now = Date.now(), today = kst(), hm = Number(kst(new Date(), 'HHmm'));
  let calls = 0, got = 0;
  for (let k = 0; k < DAYS + 5 && Date.now() < deadline; k++) {
    const d = kst(new Date(now - k * 86400000));
    const f = path.join(DD, d + '.json'), o = rj(f, null);
    // 오늘은 한 시간마다, 어제는 오늘 아침에 한 번 더(밤늦게 들어온 공시), 그 전 날은 한 번만
    if (o) {
      if (d === today && now - (o.at || 0) < (hm >= 700 && hm < 2200 ? 60 : 180) * 60000) continue;
      if (d !== today && (o.fin || now - (o.at || 0) < 180 * 60000)) continue;
    }
    const rows = [];
    try {
      for (let p = 1; p <= 60; p++) {
        const j = ctx.dartJson_('list.json', { bgn_de: d, end_de: d, page_no: p, page_count: 100 }); calls++;
        (j.list || []).forEach(x => { const r = disRow(x); if (r) rows.push(r); });
        if (!j.total_page || p >= j.total_page) break;
      }
    } catch (e) { console.log('[공시목록] 오류', d, e.message); break; }
    writeFileSync(f, JSON.stringify({ d, at: now, fin: d !== today && (k > 1 || hm >= 900), rows }));
    got++;
  }
  // 범위 밖 날짜는 지웁니다
  const keep = kst(new Date(now - (DAYS + 5) * 86400000));
  readdirSync(DD).filter(f => /^\d{8}\.json$/.test(f) && f.slice(0, 8) < keep).forEach(f => rmSync(path.join(DD, f)));
  if (got) console.log('[공시목록]', `새로 받은 날 ${got}, OpenDART ${calls}번`);
}

// 네이버 종목 뉴스 응답 → [[시각(yyyyMMddHHmm), 언론사, 제목, 주소], ...]
export function newsRows(j) {
  const out = [], seen = new Set();
  (Array.isArray(j) ? j : []).forEach(g => (g.items || []).forEach(x => {
    const u = String(x.mobileNewsUrl || (x.officeId && x.articleId ? `https://n.news.naver.com/mnews/article/${x.officeId}/${x.articleId}` : ''));
    if (!/^https:\/\/n\.news\.naver\.com\//.test(u) || seen.has(u)) return; seen.add(u);
    out.push([String(x.datetime || ''), String(x.officeName || ''), String(x.titleFull || x.title || '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/<[^>]+>/g, ''), u]);
  }));
  return out.sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 20);
}

async function getNews(code) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(`https://m.stock.naver.com/api/news/stock/${code}?pageSize=20&page=1`, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://m.stock.naver.com/' }, signal: AbortSignal.timeout(12000) });
      if (r.ok) return newsRows(JSON.parse(await r.text()));
    } catch (e) {}
    await new Promise(res => setTimeout(res, 500));
  }
  return null;
}

// first: 먼저 받을 종목(그날 카드 종목 등). 나머지는 시가총액 순으로 돌아가며 받습니다.
export async function newsStep(first, all, deadline) {
  mkdirSync(ND, { recursive: true });
  const now = Date.now(), hour = Number(kst(new Date(), 'H')), day = hour >= 7 && hour < 22;
  const age = c => { const o = rj(path.join(ND, c + '.json'), null); return o ? now - (o.at || 0) : Infinity; };
  const seen = new Set(), todo = [];
  first.forEach(c => { if (!seen.has(c) && age(c) > (day ? 60 : 180) * 60000) { seen.add(c); todo.push(c); } });
  all.forEach(c => { if (!seen.has(c) && age(c) > (day ? 6 : 12) * 3600000) { seen.add(c); todo.push(c); } });
  let i = 0, got = 0;
  const work = async () => {
    while (i < todo.length && Date.now() < deadline) {
      const c = todo[i++], r = await getNews(c);
      if (r) { writeFileSync(path.join(ND, c + '.json'), JSON.stringify({ at: now, n: r })); got++; }
    }
  };
  await Promise.all(Array.from({ length: 6 }, work));
  console.log('[뉴스]', `새로 ${got}종목, 남은 것 ${Math.max(0, todo.length - i)}`);
}

export function exportExtras(site) {
  let nd = 0, nn = 0;
  // 공시: 종목별 최근 6개월, 최근 것부터 200건까지
  if (existsSync(DD)) {
    const by = new Map();
    readdirSync(DD).filter(f => /^\d{8}\.json$/.test(f)).sort().reverse().forEach(f => {
      (rj(path.join(DD, f), {}).rows || []).forEach(r => { let a = by.get(r[0]); if (!a) by.set(r[0], a = []); if (a.length < 200) a.push(r.slice(1)); });
    });
    const o = path.join(site, 'data/dis'); mkdirSync(o, { recursive: true });
    for (const [c, a] of by) { writeFileSync(path.join(o, c + '.json'), JSON.stringify(a)); nd++; }
    // 모은 날짜 범위: 화면에서 "언제부터 모았는지" 보여 주려고
    const ds = readdirSync(DD).filter(f => /^\d{8}\.json$/.test(f)).map(f => f.slice(0, 8)).sort();
    writeFileSync(path.join(o, 'range.json'), JSON.stringify({ from: ds[0] || '', to: ds[ds.length - 1] || '', n: ds.length }));
    // 이름으로 적은 것은 섹터 자료에서 코드를 찾습니다
    const nm2c = {}; try { const sd = path.join(G.STORE, 'sector'), sf = readdirSync(sd).filter(f => /^\d{8}\.json$/.test(f)).sort().pop(); (rj(path.join(sd, sf), {}).g || []).forEach(g => (g.s || []).forEach(x => { nm2c[x[1]] = x[0]; })); } catch (e) {}
    try { readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'debug.txt'), 'utf8').split(/\s+/).filter(Boolean).map(c => nm2c[c] || c).forEach(c => console.log('[공시목록] 대조', c, JSON.stringify((by.get(c) || []).slice(0, 5)), '뉴스', (rj(path.join(ND, c + '.json'), { n: [] }).n || []).length, '건')); } catch (e) {}
  }
  if (existsSync(ND)) {
    const o = path.join(site, 'data/news'); mkdirSync(o, { recursive: true });
    readdirSync(ND).filter(f => /^\w{6}\.json$/.test(f)).forEach(f => { copyFileSync(path.join(ND, f), path.join(o, f)); nn++; });
  }
  return `공시 ${nd}종목 · 뉴스 ${nn}종목`;
}
