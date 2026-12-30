// 종목설명 "사업의 내용": 최근 사업보고서 II장에서 요약에 쓸 원문을 뽑아 bizsrc/종목코드.json 에 둡니다(AI 없이, 비용 없음).
// - 요약 글은 관리자가 "업데이트 실시"라고 하면 Claude 대화 쪽에서 bizsrc를 읽고 bizdata/종목코드.json 으로 씁니다.
// - 대상: 앱 카드에 나온 종목(최근 1년). 이미 같은 해 사업보고서로 요약한 종목은 건너뜁니다.
// - 아래 Haiku 묶음 요청 경로는 꺼 두었어요(BIZ_AI=1 과 ANTHROPIC_API_KEY 가 둘 다 있을 때만).
// - 종목당 사업보고서 1년치마다 한 번만 요약해 bizdata/종목코드.json 에 둡니다(저장소에 커밋).
// - 신사업(정관 사업목적 추가)은 AI 없이 원문 표에서 찾습니다. AI는 원문에 있는 내용만 쓰게 합니다.
// - 요청은 Message Batches(반값)로 묶어 보냅니다.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as G from './shim.mjs';
import { loadApp } from './run.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'bizdata'), SRC = path.join(HERE, '..', 'bizsrc');
const MODEL = 'claude-haiku-5-5';
const LIMIT = Number(process.env.BIZ_LIMIT || 1000);       // 한 번에 요약할 종목 수
const DART_BUDGET = Number(process.env.BIZ_DART || 3000);  // 이 실행에서 쓸 OpenDART 요청 수(정기 업데이트 몫을 남김)
const CUR_CHARS = 40000, PREV_CHARS = 20000;               // 종목당 보내는 글자 수(입력이 10만 토큰을 넘지 않게)
const T0 = Date.now(), MAX_MS = Number(process.env.BIZ_MAX_MIN || 300) * 60000;

/* ---------- 원문에서 글 뽑기 ---------- */
export function plainText(xml) {
  return String(xml || '').replace(/<TABLE[\s\S]*?<\/TABLE>/gi, '\n').replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n');
}
// II. 사업의 내용 ~ III. 재무에 관한 사항 (목차·참조 문구가 아닌 실제 제목 줄)
export function bizSection(plain) {
  const lines = plain.split('\n').map(l => l.trim());
  // 시작 후보: "II. 사업의 내용" 제목 줄, 또는 "1. 사업의 개요" 줄(참조·참고 문구는 빼고). 목차나 "~부분을 참조" 같은 줄을 잘못 집지 않도록
  // 후보마다 다음 "III. 재무에 관한 사항"까지 잘라 보고, 가장 긴 것을 씁니다.
  const isRef = l => /참조|참고|『|』|「|」/.test(l) || l.length >= 40;
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (isRef(l)) continue;
    if (/^(II|Ⅱ)\.?\s*사업의\s*내용/.test(l) || /^1\.\s*(\(.*?\))?\s*사업의\s*개요/.test(l)) starts.push(i);
  }
  let best = '';
  for (const a of starts) {
    let b = lines.findIndex((l, i) => i > a && /^(III|Ⅲ)\.?\s*재무에\s*관한\s*사항/.test(l) && l.length < 40);
    if (b < 0) b = lines.length;
    const t = lines.slice(a, b).filter(Boolean).join('\n');
    if (t.length > best.length) best = t;
  }
  return best;
}
// 정관 "사업목적 추가 현황표"의 항목: { name, why }
export function addedPurposes(plain) {
  const out = [], lines = plain.split('\n').map(l => l.trim());
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\d+\.\s*(.{2,60}?)\s*\(1\)\s*사업\s*분야\s*및\s*진출\s*목적/);
    if (!m) continue;
    const name = m[1].trim(), why = (lines[i + 1] || '').slice(0, 300);
    if (!out.some(o => o.name === name)) out.push({ name, why });
  }
  return out;
}
const normName = s => String(s).replace(/[\s·ㆍ,.()]/g, '');
const sents = t => String(t).split(/\n|(?<=다\.)\s*/).map(x => x.trim()).filter(x => x.length > 25 && x.length < 400 && !/^※|참고하시기|참조하시기/.test(x));
// 사업의 개요 앞부분(요약의 바탕)
export function overview(sec) {
  const lines = sec.split('\n'); let a = lines.findIndex(l => /^1\.\s*(\(.*?\))?\s*사업의\s*개요/.test(l) && !/참조|참고|』/.test(l)); if (a < 0) a = 0;
  let b = lines.findIndex((l, i) => i > a && /^2\.\s*(\(.*?\))?\s*주요\s*제품/.test(l)); if (b < 0) b = lines.length;
  return lines.slice(a, b).join('\n').slice(0, 2200);
}
// 회사 자신에 대한 문장(업계 설명이 길어 개요 앞부분에 회사 얘기가 없을 때 쓰는 바탕)
export function ownSents(sec) {
  const out = []; let n = 0;
  for (const s of sents(sec)) {
    if (!/^(당사|회사|연결회사|연결실체|동사|지배회사|종속회사)|당사(는|의|가|와|를)/.test(s)) continue;
    if (/참고하|참조하|해당사항|기재하였|작성하였|재작성/.test(s)) continue;
    const t = s.slice(0, 300); if (out.includes(t)) continue;
    out.push(t); n += t.length; if (out.length >= 14 || n > 2600) break;
  }
  return out;
}
// 매출 비중·주요 숫자 문장
export function mixSents(sec) { return sents(sec).filter(s => /(매출|판매).*\d+(\.\d+)?\s*%|매출(액)?은\s*[\d,.]+\s*(조|억)/.test(s)).slice(0, 4).map(s => s.slice(0, 260)); }
// 작년 보고서와 비교해 새로 나온 문장(새 제품·내용 후보)
const grams = s => { const t = String(s).replace(/[\d,.\s%]/g, ''); const g = new Set(); for (let i = 0; i + 3 <= t.length; i++) g.add(t.slice(i, i + 3)); return g; };
export function newSents(cur, prev) {
  const P = sents(prev).map(grams), out = [];
  for (const s of sents(cur)) {
    if (!/(신규|새로|처음|출시|진출|인수|양산|착수|론칭|런칭|선보|개발|수주|공급\s*계약)/.test(s)) continue;
    const g = grams(s); if (!g.size) continue;
    let best = 0; for (const h of P) { let n = 0; for (const x of g) if (h.has(x)) n++; best = Math.max(best, n / g.size); }
    if (best < 0.35) out.push(s.slice(0, 240));
    if (out.length >= 8) break;
  }
  return out;
}

/* ---------- AI에 보내는 글 ---------- */
const SYSTEM = `당신은 한국 상장사 사업보고서를 읽고 투자자에게 짧게 알려 주는 도우미입니다.
규칙:
- 주어진 원문에 적힌 내용만 씁니다. 원문에 없는 숫자, 회사, 제품, 전망은 쓰지 않습니다.
- summary: 올해 보고서의 "사업의 내용"을 4~5줄로 요약합니다. 한 줄에 한 가지, 60자 안팎의 쉬운 존댓말 문장(~예요/~해요). 무엇을 만들거나 파는지, 부문별 매출 비중, 그해 주요 숫자(매출·판매량 등), 눈에 띄는 변화를 담습니다.
- newItems: 작년 보고서에는 없고 올해 보고서에 새로 나온 제품·서비스·사업 내용(최대 4개). 작년에도 있던 것, 단순한 숫자 변화, 시장 전망은 넣지 않습니다. 없으면 빈 배열.
- 각 newItems의 detail은 원문에 근거한 한 문장입니다.`;
const SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'array', items: { type: 'string' } },
    newItems: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title', 'detail'], additionalProperties: false } }
  },
  required: ['summary', 'newItems'],
  additionalProperties: false
};
function request(sc, name, cur, prev) {
  return {
    custom_id: sc,
    params: {
      model: MODEL, max_tokens: 4000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: 'user', content: `회사: ${name}\n\n<올해_보고서 연도="${cur.y}">\n${cur.text}\n</올해_보고서>\n\n<작년_보고서 연도="${prev ? prev.y : ''}">\n${prev ? prev.text : '(없음)'}\n</작년_보고서>` }]
    }
  };
}

/* ---------- 실행 ---------- */
async function main() {
  const AI = process.env.BIZ_AI === '1' && !!process.env.ANTHROPIC_API_KEY;
  const ctx = loadApp();
  mkdirSync(OUT, { recursive: true }); mkdirSync(SRC, { recursive: true });
  const meta = JSON.parse(readFileSync(path.join(G.STORE, 'search', 'meta.json'), 'utf8'));
  const only = (process.env.BIZ_CODES || '').split(/[,\s]+/).filter(Boolean);
  // 앱 카드에 나온 종목(최근 1년치 결과)
  const shown = new Set(), res = ctx.store_('result'), from = ctx.ymdShift_(ctx.ymd_(new Date()), -366);
  for (const k of G.sheetKeys('result')) { if (!/^r:\d{8}$/.test(k) || k.slice(2) < from) continue; ((res.get(k) || {}).items || []).forEach(i => { if (i.code) shown.add(i.code); }); }
  const ALL = process.env.BIZ_ALL === '1'; // 전 종목(종목검색에 있는 모든 종목)
  const SH = String(process.env.BIZ_SHARD || '').match(/^(\d+)\/(\d+)$/); // 여러 작업으로 나눠 받기(예: 2/6)
  const list = (meta.list || []).filter(x => only.length ? only.includes(x[0]) : ALL ? true : shown.has(x[0])).filter((x, i) => !SH || i % Number(SH[2]) === Number(SH[1]));
  console.log(`[사업의 내용] 대상 종목 ${list.length}개 (앱 카드에 나온 종목 ${shown.size}개${ALL ? ' · 전 종목' : ''})`);
  const lastYear = Number(G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy')) - 1;
  let dart = 0;
  const reqs = [], info = {};
  // 여러 종목의 사업보고서 파일을 한꺼번에 받습니다(한 종목씩 받으면 파일이 커서 느림).
  let todo = [];
  const flush = () => {
    if (!todo.length) return;
    let texts = {};
    try { texts = ctx.fetchDocs_(todo.flatMap(t => t.reps.map(r => r.n))); } catch (e) { console.log('[사업의 내용] 원문 받기 오류', e.message); }
    for (const { sc, name, reps } of todo) {
      const docs = reps.map(r => { const p = plainText(texts[r.n]); return { y: r.y, n: r.n, plain: p, sec: bizSection(p) }; }).filter(d => d.sec);
      if (!docs.length) { console.log('[사업의 내용] II장을 찾지 못함', sc, name); continue; }
      const cur = docs[0], prev = docs[1] && docs[1].y < cur.y ? docs[1] : null;
      // 신사업: 올해 정관 사업목적 추가 항목 중 작년에 없던 것
      const addC = addedPurposes(cur.plain), addP = prev ? addedPurposes(prev.plain) : [];
      const newBiz = prev ? addC.filter(a => !addP.some(b => normName(b.name) === normName(a.name))) : [];
      info[sc] = { y: cur.y, n: cur.n, prevY: prev ? prev.y : null, newBiz, corp: name };
      writeFileSync(path.join(SRC, sc + '.json'), JSON.stringify({ corp: name, sc, y: cur.y, n: cur.n, prevY: prev ? prev.y : null, newBiz, overview: overview(cur.sec), own: ownSents(cur.sec), secLen: cur.sec.length, mix: mixSents(cur.sec), cand: prev ? newSents(cur.sec, prev.sec) : [] }));
      if (AI) reqs.push(request(sc, name, { y: cur.y, text: cur.sec.slice(0, CUR_CHARS) }, prev ? { y: prev.y, text: prev.sec.slice(0, PREV_CHARS) } : null));
      else reqs.push(null);
    }
    todo = [];
  };
  for (const x of list) {
    if (reqs.length + todo.length >= LIMIT || dart + 3 > DART_BUDGET || Date.now() - T0 > Number(process.env.BIZ_MIN || 45) * 60000) break;
    const [sc, cc, name] = x, f = path.join(OUT, sc + '.json');
    const old = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
    const force = only.length > 0; // 종목을 콕 집어 돌리면 이미 뽑아 둔 것도 다시 뽑음
    if (!force && old && old.y >= lastYear) continue; // 이미 최신 사업보고서로 요약함(1년에 한 번)
    const srcF = path.join(SRC, sc + '.json');
    if (!force && !AI && existsSync(srcF) && JSON.parse(readFileSync(srcF, 'utf8')).y >= lastYear) continue; // 원문은 이미 뽑아 둠
    if (old && old.none && Date.now() - Date.parse(old.at) < 30 * 86400000) continue; // 사업보고서가 없는 종목은 30일 뒤 다시
    let reps = [];
    try {
      dart++;
      const j = ctx.dartJson_('list.json', { corp_code: cc, bgn_de: (lastYear - 2) + '0101', end_de: G.Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd'), pblntf_detail_ty: 'A001', page_count: 20 });
      reps = (j.list || []).filter(r => /^사업보고서\s*\(\d{4}\.\d{2}\)/.test(r.report_nm.replace(/\[.*?\]/g, '').trim()))
        .map(r => ({ n: r.rcept_no, y: Number((r.report_nm.match(/\((\d{4})\.\d{2}\)/) || [])[1]) }))
        .sort((a, b) => b.y - a.y || (a.n < b.n ? 1 : -1))
        .filter((r, i, a) => a.findIndex(o => o.y === r.y) === i).slice(0, ALL && !only.length ? 1 : 2); // 정정본이 있으면 연도마다 최신 하나(전 종목일 때는 올해 것만 받아 빠르게)
    } catch (e) { console.log('[사업의 내용] 목록 오류', sc, e.message); continue; }
    if (!reps.length) { writeFileSync(f, JSON.stringify({ none: 1, at: new Date().toISOString() })); continue; }
    if (!force && old && old.y >= reps[0].y) continue;
    dart += reps.length;
    todo.push({ sc, name, reps });
    if (todo.length >= 6) flush();
  }
  flush();
  console.log(`[사업의 내용] 원문을 뽑은 종목 ${reqs.length}개 · OpenDART 요청 약 ${dart}건`);
  if (!AI || !reqs.length) return;
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic();
  const batch = await client.messages.batches.create({ requests: reqs });
  console.log('[사업의 내용] 묶음 요청', batch.id);
  let b = batch;
  while (b.processing_status !== 'ended') {
    if (Date.now() - T0 > MAX_MS) { console.log('[사업의 내용] 시간이 다 되어 기다리기를 멈춰요. 묶음 요청', b.id); break; }
    await new Promise(r => setTimeout(r, 60000));
    b = await client.messages.batches.retrieve(batch.id);
    console.log(`[사업의 내용] 진행: 처리 중 ${b.request_counts.processing}, 완료 ${b.request_counts.succeeded}, 오류 ${b.request_counts.errored}`);
  }
  if (b.processing_status !== 'ended') { writeFileSync(path.join(OUT, '_pending.json'), JSON.stringify({ id: b.id, info, at: new Date().toISOString() })); return; }
  await collect(client, b.id, info);
}

export async function collect(client, id, info) {
  let ok = 0, bad = 0, inTok = 0, outTok = 0;
  for await (const r of await client.messages.batches.results(id)) {
    const sc = r.custom_id, i = info[sc]; if (!i) continue;
    if (r.result.type !== 'succeeded') { bad++; console.log('[사업의 내용] 실패', sc, r.result.type); continue; }
    const m = r.result.message;
    inTok += m.usage.input_tokens || 0; outTok += m.usage.output_tokens || 0;
    if (m.stop_reason !== 'end_turn') { bad++; console.log('[사업의 내용] 끝까지 못 씀', sc, m.stop_reason); continue; }
    const t = m.content.filter(c => c.type === 'text').map(c => c.text).join('');
    let j; try { j = JSON.parse(t); } catch (e) { bad++; console.log('[사업의 내용] JSON 아님', sc); continue; }
    const summary = (j.summary || []).filter(s => typeof s === 'string').map(s => s.trim()).filter(Boolean).slice(0, 5);
    const newItems = (j.newItems || []).filter(o => o && o.title && o.detail).slice(0, 4).map(o => ({ title: String(o.title).slice(0, 60), detail: String(o.detail).slice(0, 300) }));
    writeFileSync(path.join(OUT, sc + '.json'), JSON.stringify({ corp: i.corp, y: i.y, n: i.n, prevY: i.prevY, summary, newBiz: i.newBiz, newItems, model: MODEL, at: new Date().toISOString() }));
    ok++;
  }
  console.log(`[사업의 내용] 저장 ${ok}개 · 실패 ${bad}개 · 입력 ${inTok} 토큰 · 출력 ${outTok} 토큰`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  // 지난번에 기다리다 멈춘 묶음 요청이 있으면 먼저 결과를 받습니다(이미 낸 요청이라 추가 비용 없음).
  const pend = path.join(OUT, '_pending.json');
  if (process.env.BIZ_AI === '1' && existsSync(pend) && process.env.ANTHROPIC_API_KEY) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const client = new Anthropic(), p = JSON.parse(readFileSync(pend, 'utf8'));
    const b = await client.messages.batches.retrieve(p.id);
    if (b.processing_status === 'ended') { await collect(client, p.id, p.info); (await import('node:fs')).rmSync(pend); }
  }
  await main();
}

