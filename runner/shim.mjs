// Google Apps Script의 UrlFetchApp·Utilities·SpreadsheetApp 등을 Node에서 흉내 냅니다.
// 저장은 store/ 폴더의 JSON 파일로 합니다(GitHub Actions 캐시로 실행 사이에 이어집니다).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STORE = process.env.STORE_DIR || path.join(HERE, '..', 'store');
mkdirSync(STORE, { recursive: true });
const readJson = (f, d) => { try { return JSON.parse(readFileSync(path.join(STORE, f), 'utf8')); } catch (e) { return d; } };
const writeJson = (f, o) => writeFileSync(path.join(STORE, f), JSON.stringify(o));

/* ---------- 네트워크 ---------- */
let fetchImpl = (reqs) => {
  const out = execFileSync(process.execPath, [path.join(HERE, 'fetch-worker.mjs')], {
    input: JSON.stringify(reqs.map(r => ({ url: r.url, headers: r.headers || {}, to: r.to || 0 }))),
    maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'inherit']
  });
  return JSON.parse(out.toString('utf8'));
};
export function setFetchImpl(f) { fetchImpl = f; }

function decode(buf, enc) {
  enc = String(enc || 'utf-8').toLowerCase();
  if (enc === 'euc-kr' || enc === 'cp949' || enc === 'ms949') enc = 'euc-kr';
  return new TextDecoder(enc).decode(buf);
}
function makeBlob(buf, name) {
  return {
    bytes: buf, name: name || '',
    setContentType() { return this; },
    getName() { return this.name; },
    getDataAsString(enc) { return decode(this.bytes, enc); },
    getBytes() { return this.bytes; }
  };
}
function makeResp(r) {
  const buf = Buffer.from(r.b64 || '', 'base64');
  return {
    getResponseCode: () => r.status,
    getContentText: (enc) => decode(buf, enc),
    getBlob: () => makeBlob(buf)
  };
}
// OpenDART 하루 요청 수 (한국 날짜 기준). 하루 한도(약 2만 건)를 넘지 않게 종목검색 자료 모으기가 이 수를 봅니다.
const kstDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date()).replace(/-/g, '');
const quota = readJson('quota.json', { day: '', n: 0 });
function countDart(reqs) {
  const d = kstDay();
  if (quota.day !== d) { quota.day = d; quota.n = 0; }
  for (const r of reqs) if (/opendart\.fss\.or\.kr/.test(r.url)) quota.n++;
}
export function dartUsed() { const d = kstDay(); return quota.day === d ? quota.n : 0; }
export const UrlFetchApp = {
  fetch(url, opts) { countDart([{ url }]); return makeResp(fetchImpl([{ url, headers: (opts && opts.headers) || {}, to: (opts && opts.timeoutSec) || 0 }])[0]); },
  fetchAll(reqs) {
    if (!reqs.length) return [];
    countDart(reqs);
    return fetchImpl(reqs.map(r => ({ url: r.url, headers: r.headers || {}, to: r.timeoutSec || 0 }))).map(makeResp);
  }
};

/* ---------- 압축 해제(zip) ---------- */
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip 파일이 아님');
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8');
    const lnl = buf.readUInt16LE(off + 26), lxl = buf.readUInt16LE(off + 28);
    const start = off + 30 + lnl + lxl;
    const raw = buf.slice(start, start + csize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    files.push(makeBlob(data, name));
    p += 46 + nlen + xlen + clen;
  }
  return files;
}

/* ---------- 날짜 ---------- */
function formatDate(d, tz, fmt) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short'
  }).formatToParts(d).map(x => [x.type, x.value]));
  const dow = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[parts.weekday];
  return fmt.replace(/yyyy|MM|dd|HH|mm|H|u/g, t => ({
    yyyy: parts.year, MM: parts.month, dd: parts.day, HH: parts.hour, mm: parts.minute,
    H: String(Number(parts.hour)), u: String(dow)
  })[t]);
}
export const Utilities = { formatDate, unzip: (blob) => unzip(blob.bytes), sleep: (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } };

/* ---------- 시트(저장소) ---------- */
const sheets = readJson('sheets.json', {});
function sheetApi(name) {
  const rows = sheets[name];
  return {
    getLastRow: () => rows.length,
    getRange(r, c, nr, nc) {
      nr = nr || 1; nc = nc || 1;
      return {
        getValues: () => rows.slice(r - 1, r - 1 + nr).map(x => { const a = x.slice(c - 1, c - 1 + nc); while (a.length < nc) a.push(''); return a; }),
        setValue(v) { while (rows.length < r) rows.push(['', '']); rows[r - 1][c - 1] = v; return this; },
        setValues(vals) { vals.forEach((v, i) => { while (rows.length < r + i) rows.push(['', '']); v.forEach((x, j) => { rows[r - 1 + i][c - 1 + j] = x; }); }); return this; },
        setNumberFormat() { return this; }
      };
    },
    clearContents() { rows.length = 0; }
  };
}
const ss = {
  getSheetByName: (n) => sheets[n] ? sheetApi(n) : null,
  insertSheet: (n) => { sheets[n] = sheets[n] || []; return sheetApi(n); },
  getId: () => 'local'
};
export const SpreadsheetApp = { create: () => ss, openById: () => ss };

/* ---------- 속성·캐시 ---------- */
const props = readJson('props.json', {});
export const PropertiesService = {
  getScriptProperties: () => ({
    getProperty: (k) => k === 'DART_API_KEY' ? (process.env.DART_API_KEY || null) : (props[k] == null ? null : props[k]),
    setProperty: (k, v) => { if (k !== 'DART_API_KEY') props[k] = String(v); },
    deleteProperty: (k) => { delete props[k]; }
  })
};
const cache = readJson('cache.json', {});
export const CacheService = {
  getScriptCache: () => ({
    get: (k) => { const e = cache[k]; return e && e.x > Date.now() ? e.v : null; },
    put: (k, v, ttl) => { cache[k] = { v: String(v), x: Date.now() + (ttl || 600) * 1000 }; }
  })
};
export function cacheEntries(prefix) {
  return Object.keys(cache).filter(k => k.startsWith(prefix) && cache[k].x > Date.now()).map(k => [k, cache[k].v]);
}
export const LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) };
export const Logger = { log: (...a) => console.log(...a) };

export function persist() {
  for (const k of Object.keys(cache)) if (cache[k].x <= Date.now()) delete cache[k];
  writeJson('sheets.json', sheets);
  writeJson('props.json', props);
  writeJson('cache.json', cache);
  writeJson('quota.json', quota);
}
export function sheetKeys(name) { return (sheets[name] || []).map(r => String(r[0])).filter(Boolean); }
