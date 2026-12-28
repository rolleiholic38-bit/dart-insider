// 요청 묶음을 동시에 보내고 결과를 JSON으로 돌려줍니다(본 실행기는 이 결과를 동기식으로 받습니다).
import { readFileSync } from 'node:fs';
const reqs = JSON.parse(readFileSync(0, 'utf8'));
const one = async (r) => {
  const t0 = Date.now();
  try { return await one0(r); } finally { const ms = Date.now() - t0; if (ms > 15000) process.stderr.write(`[느린 주소] ${ms}ms ${String(r.url).replace(/crtfc_key=[^&]+/, 'crtfc_key=…').slice(0, 160)}\n`); }
};
const one0 = async (r) => {
  const tries = r.to ? 1 : 2, lim = r.to ? r.to * 1000 : 45000; // 빨리 포기해도 되는 요청(종목설명 등)은 한 번, 짧게
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), lim);
      const res = await fetch(r.url, { headers: r.headers || {}, signal: ac.signal, redirect: 'follow' });
      const buf = Buffer.from(await res.arrayBuffer());
      clearTimeout(timer);
      return { status: res.status, b64: buf.toString('base64') };
    } catch (e) {
      if (attempt === tries - 1) return { status: 0, b64: '', error: String(e && e.message || e) };
    }
  }
};
const out = await Promise.all(reqs.map(one));
process.stdout.write(JSON.stringify(out));
