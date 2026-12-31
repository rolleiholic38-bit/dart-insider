// 화면 확인용: runner/shot.txt에 적힌 주소 끝(#sector-285 등)을 휴대폰 폭(412px)으로 찍어 로그에 base64로 남깁니다(사이트에는 영향 없음).
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
export async function shots(site) {
  const f = path.join(HERE, 'shot.txt'); if (!existsSync(f)) return;
  const list = readFileSync(f, 'utf8').split(/\s+/).filter(Boolean); if (!list.length) return;
  const bin = ['google-chrome', 'chromium-browser', 'chromium'].find(b => { try { execFileSync('which', [b]); return true; } catch (e) { return false; } });
  if (!bin) { console.log('[shot] 크롬 없음'); return; }
  const types = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
  const srv = createServer((q, r) => {
    let p = decodeURIComponent(q.url.split('?')[0]); if (p.endsWith('/')) p += 'index.html';
    const fp = path.join(site, p);
    if (!fp.startsWith(site) || !existsSync(fp) || statSync(fp).isDirectory()) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'Content-Type': types[path.extname(fp)] || 'application/octet-stream' }); r.end(readFileSync(fp));
  });
  await new Promise(res => srv.listen(8765, res));
  for (const h of list) {
    const out = `/tmp/shot-${h.replace(/\W/g, '_')}.png`;
    try {
      await new Promise((res, rej) => { const { execFile } = require_(); execFile(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', '--window-size=412,1400', '--virtual-time-budget=20000', '--screenshot=' + out, 'http://127.0.0.1:8765/index.html#' + h], { timeout: 90000 }, e => e ? rej(e) : res()); });
      const b = readFileSync(out).toString('base64');
      for (let i = 0; i < b.length; i += 8000) console.log(`[shot] ${h} ${i / 8000 | 0} ${b.slice(i, i + 8000)}`);
      console.log(`[shot] ${h} end`);
    } catch (e) { console.log('[shot] 오류', h, e.message); }
  }
  srv.close();
}
import * as CP from 'node:child_process';
const require_ = () => CP;
