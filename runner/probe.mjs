import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
// 조사용: runner/probe.txt의 주소를 받아 앞부분과 그 안의 데이터 주소를 찍어 봅니다(사이트에는 영향 없음).
async function probe() {
  const f = path.join(HERE, 'probe.txt'); if (!existsSync(f)) return;
  for (const line of readFileSync(f, 'utf8').split(/\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#'))) {
    let [url, ...keys] = line.split(/\s+/); let body = null;
    if (url === 'POST') { url = keys.shift(); body = keys.shift(); }
    try {
      const hd = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36', Referer: /krx/.test(url) ? 'https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd?menuId=MDC0201020303' : new URL(url).origin + '/' };
      if (body) hd['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      hd.Origin = 'https://rolleiholic38-bit.github.io';
      const r = await fetch(url, body ? { method: 'POST', headers: hd, body } : { headers: hd });
      const t = await r.text();
      console.log('[probe]', r.status, t.length, url, '→', r.url, 'ACAO', r.headers.get('access-control-allow-origin'));
      const txt = t.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      console.log('[probe text]', txt.slice(0, 1200)); try { const jj = JSON.parse(t); if (jj.output) console.log('[probe rows]', jj.output.length, JSON.stringify(Object.keys(jj.output[0] || {}))); } catch (e) {}
      const urls = [...new Set([...t.matchAll(/["'(]((?:https?:)?\/?[\w./-]*(?:\.json|\.aspx|\.asp|ajax|api)[\w./?=&%-]*)/gi)].map(m => m[1]))].slice(0, 60);
      console.log('[probe urls]', urls.join(' '));
      for (const k of keys) { let i = -1, n = 0; while ((i = t.indexOf(k, i + 1)) >= 0 && n++ < 4) console.log('[probe key]', k, JSON.stringify(t.slice(Math.max(0, i - 300), i + 500))); }
    } catch (e) { console.log('[probe] 오류', url, e.message); }
  }
}

await probe();
