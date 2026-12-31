// 종목별 투자자 수급(HTS '종목별투자자'처럼 기관 세부까지): KRX 정보데이터시스템 '투자자별 순매수상위종목'.
// 투자자 하나·시장 하나에 그날 거래한 전 종목이 한 번에 나와서, 하루치는 12투자자 × 2시장 = 24번이면 됩니다.
// 값은 순매수 거래대금(백만원). 로그인·열쇠 필요 없음. OpenDART는 쓰지 않음.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import * as G from './shim.mjs';

const DIR = path.join(G.STORE, 'flow');
const URL_ = 'https://data.krx.co.kr/comm/bldAttendant/getJsonData.cmd';
const HD = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
  Referer: 'https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd?menuId=MDC0201020303',
  'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
};
// 칸 순서(앱 표와 같음, HTS 종목별투자자와 같은 순서): 개인, 외국인, 기관계, 금융투자, 보험, 투신, 사모, 은행, 기타금융, 연기금등, 기타법인, 내외국인(기타외국인)
export const COLS = ['개인', '외국인', '기관계', '금융투자', '보험', '투신', '사모', '은행', '기타금융', '연기금등', '기타법인', '내외국인'];
const TYPES = [['8000', 0], ['9000', 1], ['7050', 2], ['1000', 3], ['2000', 4], ['3000', 5], ['3100', 6], ['4000', 7], ['5000', 8], ['6000', 9], ['7100', 10], ['9001', 11]];
const VER = 2; // 칸이 바뀌면 올려서 지난 날을 다시 받습니다
const KEEP = 60; // 종목마다 최근 60거래일
const log = (...a) => console.log('[수급]', ...a);
const rj = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch (e) { return d; } };

async function krx(body, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(URL_, { method: 'POST', headers: HD, body: new URLSearchParams(body).toString(), signal: AbortSignal.timeout(20000) });
      if (r.ok) { const t = await r.text(); try { return JSON.parse(t); } catch (e) {} }
    } catch (e) {}
    await new Promise(res => setTimeout(res, 800 * (i + 1)));
  }
  return null;
}

// KRX 응답(output 줄)을 칸에 더합니다. 값은 백만원 단위로 반올림
export function addRows(acc, rows, col) {
  (rows || []).forEach(x => {
    const c = String(x.ISU_SRT_CD || ''); if (!/^\w{6}$/.test(c)) return;
    const v = Number(String(x.NETBID_TRDVAL || '0').replace(/,/g, '')); if (!isFinite(v)) return;
    const a = acc[c] || (acc[c] = new Array(COLS.length).fill(0));
    a[col] += v / 1e6;
  });
  return acc;
}
const round = acc => { Object.keys(acc).forEach(c => { acc[c] = acc[c].map(v => Math.round(v)); }); return acc; };

async function fetchDay(ymd) {
  const acc = {}; let rows = 0, bad = false;
  const jobs = []; for (const mkt of ['STK', 'KSQ']) for (const [tp, col] of TYPES) jobs.push([mkt, tp, col]);
  let i = 0;
  const work = async () => {
    while (i < jobs.length && !bad) {
      const [mkt, tp, col] = jobs[i++];
      const j = await krx({ bld: 'dbms/MDC/STAT/standard/MDCSTAT02401', locale: 'ko_KR', mktId: mkt, invstTpCd: tp, strtDd: ymd, endDd: ymd, share: '1', money: '1' });
      if (!j || !Array.isArray(j.output)) { bad = true; return; } // 받다 실패: 다음에 다시
      rows += j.output.length; addRows(acc, j.output, col);
    }
  };
  await Promise.all(Array.from({ length: 4 }, work));
  return bad ? null : { rows, v: round(acc) };
}

const ymdOf = d => G.Utilities.formatDate(d, 'Asia/Seoul', 'yyyyMMdd');

export async function flowStep(deadline) {
  mkdirSync(DIR, { recursive: true });
  const now = new Date(), today = ymdOf(now), hm = Number(G.Utilities.formatDate(now, 'Asia/Seoul', 'HHmm'));
  // 그날 값은 18시 30분 넘어서 받습니다(투자자별 집계가 확정된 뒤)
  const days = [];
  for (let k = 0; days.length < KEEP + 30 && k < 140; k++) {
    const d = new Date(now.getTime() - k * 86400000), y = ymdOf(d), dow = Number(G.Utilities.formatDate(d, 'Asia/Seoul', 'u'));
    if (dow > 5) continue;
    if (y === today && hm < 1830) continue;
    days.push(y);
  }
  const have = new Set(readdirSync(DIR).filter(f => /^\d{8}\.json$/.test(f)).map(f => f.slice(0, 8)).filter(y => { const j = rj(path.join(DIR, y + '.json'), {}); return j.h || j.ver === VER; }));
  let trade = [...have].filter(y => !rj(path.join(DIR, y + '.json'), {}).h).length, got = 0;
  for (const y of days) {
    if (Date.now() > deadline || trade >= KEEP + 2) break;
    if (have.has(y)) continue;
    const r = await fetchDay(y);
    if (!r) { log(y, '받기 실패, 다음에 다시'); break; }
    if (!r.rows && y === today && hm < 2000) continue; // 오늘 값이 아직 안 나온 것일 수 있어 휴장일로 적지 않음
    writeFileSync(path.join(DIR, y + '.json'), JSON.stringify(r.rows ? { d: y, ver: VER, v: r.v } : { d: y, h: 1 }));
    if (r.rows) { trade++; got++; }
    log(y, r.rows ? `${Object.keys(r.v).length}종목` : '휴장일');
  }
  if (got) log(`새로 ${got}거래일, 모두 ${trade}거래일`);
  // 오래된 날(받을 범위 밖)은 지웁니다
  const keep = new Set(days);
  readdirSync(DIR).filter(f => /^\d{8}\.json$/.test(f) && !keep.has(f.slice(0, 8)) && f.slice(0, 8) < days[days.length - 1]).forEach(f => rmSync(path.join(DIR, f)));
}

// 사이트: 종목마다 data/flow/코드.json = { c: 칸 이름, d: [날짜 최근 것부터], v: [[칸 값]] }
export function exportFlow(site) {
  if (!existsSync(DIR)) return 0;
  const fs = readdirSync(DIR).filter(f => /^\d{8}\.json$/.test(f)).sort().reverse();
  const by = new Map(); const ds = [];
  for (const f of fs) {
    const j = rj(path.join(DIR, f), null); if (!j || j.h || !j.v || j.ver !== VER) continue;
    if (ds.length >= KEEP) break; ds.push(j.d);
    Object.entries(j.v).forEach(([c, v]) => { let o = by.get(c); if (!o) by.set(c, o = { d: [], v: [] }); o.d.push(j.d); o.v.push(v); });
  }
  const o = path.join(site, 'data/flow'); mkdirSync(o, { recursive: true });
  for (const [c, x] of by) writeFileSync(path.join(o, c + '.json'), JSON.stringify({ c: COLS, last: ds[0], d: x.d, v: x.v }));
  // 대조용: runner/debug.txt에 적힌 종목은 최근 12거래일을 로그에 찍습니다
  try { readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'debug.txt'), 'utf8').split(/\s+/).filter(c => by.has(c)).forEach(c => { const x = by.get(c); x.d.slice(0, 12).forEach((d, i) => log('대조', c, d, COLS.map((k, j) => k + ' ' + x.v[i][j]).join(' '))); }); } catch (e) {}
  return by.size + '종목 ' + ds.length + '거래일';
}
