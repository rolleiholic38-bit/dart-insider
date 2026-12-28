// 회귀 테스트: 사용자가 잡아낸 오류들이 다시 나오지 않는지 확인합니다.
// 하나라도 실패하면 0이 아닌 값으로 끝나, 워크플로가 사이트를 올리지 않습니다.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const C = {}; vm.createContext(C);
vm.runInContext(readFileSync(path.join(ROOT, 'app', 'Code.gs'), 'utf8'), C, { filename: 'Code.gs' });
const html = readFileSync(path.join(ROOT, 'app', 'Index.html'), 'utf8');
const F = {}; // 화면 쪽 함수(grouped, lineKind, hiWhy)
{
  const js = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const grab = re => js.match(re)[0];
  const src = [grab(/const lineKind = [^\n]*/), grab(/function grouped\(src\) \{[\s\S]*?\n}\n/), grab(/function hiWhy\(o, cap\) \{[\s\S]*?\n}\n/)].join('\n');
  vm.runInNewContext(src + '\nF.lineKind = lineKind; F.grouped = grouped; F.hiWhy = hiWhy;', { F, won: v => Math.round(v / 1e8 * 10) / 10 + '억', esc: String });
}

let pass = 0, fail = 0;
const ok = (name, cond, info) => { if (cond) pass++; else { fail++; console.log('✗ 실패:', name, info === undefined ? '' : JSON.stringify(info)); } };
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= Math.abs(b) * tol + 1;
const L = (c, r, d, w, q, p, b) => ({ c, r, d, w, q, p: p == null ? null : p, b });
const docsOf = o => { const m = new Map(Object.entries(o).map(([k, v]) => ['d:' + k, v])); return { get: k => m.get(k) }; };
const T = (rows) => '<TABLE>' + rows.map(r => '<TR>' + r.map(c => '<TD>' + c + '</TD>').join('') + '</TR>').join('') + '</TABLE>';

// 1) 대현: 주고받은 증여는 준 쪽만 (신현균→신윤황 469.56만주, 정복희→신윤영·김용건 113.36만주씩) ≈ 123억
{
  const D = docsOf({
    a: { t: 'big', l: [L('GO', '증여(-)', '20261218', '신현균', -4695600, 1771), L('GI', '수증(+)', '20261218', '신윤황', 4695600, 1771), L('GO', '증여(-)', '20261218', '정복희', -2267250, 1771), L('GI', '수증(+)', '20261218', '신윤영', 1133625, 1771), L('GI', '수증(+)', '20261218', '김용건', 1133625, 1771)] },
    b: { t: 'mx', l: [L('GI', '수증(+)', '20261218', '', 4695600, null), L('GO', '증여(-)', '20261218', '', -4695600, null), L('GO', '증여(-)', '20261218', '', -2267250, null), L('GI', '수증(+)', '20261218', '', 1133625, null), L('GI', '수증(+)', '20261218', '', 1133625, null)] },
    c: { t: 'own', l: [L('GI', '수증(+)', '20261218', '', 4695600, 1771)] }
  });
  const ev = C.events_([{ n: 'a', d: '20261221', f: '신윤황', k: 'big' }, { n: 'b', d: '20261221', f: '대현', k: 'mx' }, { n: 'c', d: '20261221', f: '신윤황', k: 'own' }], D, 1771, false, true);
  ok('대현 증여 금액(준 쪽만)', near(ev.gift, (4695600 + 2267250) * 1771), ev.gift);
}
// 2) 미원화학: 7.9만주 증여를 3.5만·3.5만·0.9만주로 나눠 받음 → 준 쪽 10억만
{
  const D = docsOf({ a: { t: 'mx', l: [L('GO', '증여(-)', '20261215', '김정돈', -79000, null), L('GI', '수증(+)', '20261215', '정규환', 35000, null), L('GI', '수증(+)', '20261215', '박미희', 35000, null), L('GI', '수증(+)', '20261215', '정재훈', 9000, null)] } });
  const ev = C.events_([{ n: 'a', d: '20261221', f: '미원화학', k: 'mx' }], D, 12700, false, true);
  ok('미원화학 증여 금액', near(ev.gift, 79000 * 12700), ev.gift);
}
// 3) GS 허성준: 대량보유(9/28, 단가 있음)와 최대주주변동(9/30)에 같은 8,391주 → 한 번
{
  const D = docsOf({ a: { t: 'big', l: [L('B', '장내매수(+)', '20260928', '허성준', 8391, 115533, 100)] }, b: { t: 'mx', l: [L('B', '장내매수(+)', '20260930', '허성준', 8391, null, 100)] } });
  const ev = C.events_([{ n: 'a', d: '20260928', f: '허성준', k: 'big' }, { n: 'b', d: '20260930', f: 'GS', k: 'mx' }], D, 105000, false, true);
  ok('GS 허성준 중복 매수', ev.list.filter(e => e.c === 'B').length === 1 && near(ev.buy, 8391 * 115533), ev.list);
}
// 4) 신세계 박주형: 본인 소유보고와 이름 없는 최대주주변동 줄 → 한 번
{
  const D = docsOf({ a: { t: 'own', l: [L('B', '장내매수(+)', '20251105', '', 730, 171554)] }, b: { t: 'mx', l: [L('B', '장내매수(+)', '20251105', '', 730, null, 5)] } });
  const ev = C.events_([{ n: 'a', d: '20251105', f: '박주형', k: 'own' }, { n: 'b', d: '20251106', f: '신세계', k: 'mx' }], D, 170000, false, true);
  ok('신세계 박주형 중복 매수', ev.list.filter(e => e.c === 'B').length === 1, ev.list);
}
// 5) KT&G: 최대주주변동에 처음 적힌 보유분(변동 전 0, 단가 없음)은 매수가 아님
{
  const D = docsOf({ a: { t: 'mx', l: [L('B', '신규보고', '20250820', '', 9950000, null, 0)] } });
  const ev = C.events_([{ n: 'a', d: '20250820', f: '케이티앤지', k: 'mx' }], D, 160000, false, true);
  ok('KT&G 처음 적힌 보유분', ev.buy === 0, ev.buy);
}
// 6) 화천기공: 같은 증여가 공시 3건에 실림 → 한 번
{
  const g = () => ({ t: 'own', l: [L('GO', '증여(-)', '20261110', '권영열', -100000, 40000)] });
  const D = docsOf({ a: g(), b: g(), c: { t: 'mx', l: [L('GO', '증여(-)', '20261110', '권영열', -100000, null)] } });
  const ev = C.events_([{ n: 'a', d: '20261111', f: '권영열', k: 'own' }, { n: 'b', d: '20261112', f: '권영열', k: 'own' }, { n: 'c', d: '20261112', f: '화천기공', k: 'mx' }], D, 40000, false, true);
  ok('화천기공 같은 증여 3건', near(ev.gift, 100000 * 40000), ev.gift);
}
// 7) 에코프로머티: 주식매수선택권 행사는 매수가 아님
{
  const D = docsOf({ a: { t: 'own', l: [L('B', '주식매수선택권행사(+)', '20261020', '', 50000, 67000)] } });
  ok('선택권 행사 제외', C.events_([{ n: 'a', d: '20261021', f: '갑', k: 'own' }], D, 67000, false, true).buy === 0);
}
// 8) 기관 판단
{
  const yes = ['국민연금공단', 'AVI Global Trust PLC', '에셋밸류인베스터스리미티드', '984500CCD63FB7AD2C90', 'Dalton Investments, Inc', 'BlackRock Fund Advisors', 'KCGI Partners, L.P.', '기업은행'];
  const no = ['더블유앤파트너스', '에스케이스퀘어홀딩스', '한국자산신탁', 'Tencent Holdings Limited', '정해영', '디와이', '현대지에프홀딩스'];
  yes.forEach(n => ok('기관: ' + n, C.isInst_(n)));
  no.forEach(n => ok('기관 아님: ' + n, !C.isInst_(n)));
}
// 9) 코칩 거래계획: "직전 6개월 세부거래내역" 표가 아니라 계획 표를 읽기
{
  const t6 = [['거래일(결제일)', '거래방법', '특정증권등의 종류', '특정증권등의 수(주식수)', '취득/처분 단가(원)*', '거래금액**', '비 고'], ['2026.07.28', '장내매수(+)', '보통주', '2,931', '11,101', '32,537,031', '-'], ['2026.07.29', '장내매수(+)', '보통주', '3,000', '9,800', '29,400,000', '-']];
  const tp = [['거래개시일(결제일)', '거래종료일(결제일)', '거래기간', '거래방법', '특정증권등의 종류', '특정증권등의 수(주식수)①', '취득/처분 단가(원)②', '거래금액③', '비 고'], ['2027.01.29', '2027.02.26', '29', '증여(-)', '보통주', '870,000', '-', '-', '수증자 : 손성원']];
  const xml = '나. 거래개시일 기준 직전 6개월간 세부거래내역' + T(t6) + '다. 거래계획 (1) 거래목적' + T([['거래목적'], ['소유 주식 일부 증여']]) + '(2) 거래수량 및 거래금액' + T(tp);
  const d = C.parseDoc_('임원ㆍ주요주주특정증권등거래계획보고서', xml);
  ok('코칩 계획 종류·수량', d.c === 'G' && d.q === 870000 && !d.amt, d);
  ok('코칩 계획 검증 일치', d.chk && d.chk.ok === true, d.chk);
  const D = docsOf({ g: d, r: { t: 'plan', c: 'G', typ: '수증(+)', q: 870000, per: '2027.01.29 ~ 2027.02.26' } });
  const pa = C.planAdd_([{ k: 'plan', n: 'g', d: '20261228', f: '손진형' }, { k: 'plan', n: 'r', d: '20261228', f: '손성원' }], D, [], '20261228', () => 15720, 8770126);
  ok('코칩 계획 고강도 비율(한 번만)', near(pa.giftPct, 870000 / 8770126 * 100), pa);
  const pa2 = C.planAdd_([{ k: 'plan', n: 'r', d: '20261228', f: '손성원' }], D, [], '20261228', () => 15720, 8770126);
  ok('받는 쪽만 낸 증여 계획', near(pa2.giftPct, 870000 / 8770126 * 100), pa2);
  ok('코칩 고강도 판정', F.hiWhy({ buy: 5.4e8, gift: 0, buyPct: 0.42, giftPct: 0, planGiftPct: pa.giftPct, top: 5.4e8, topW: '손진형' }, 1.378e11).length > 0);
}
// 10) 디와이파워: 회사·최대주주 공시가 사람 자리를 차지하지 않음 (주봉환·정해영 2명)
{
  const mk = (flr, kind, lines) => ({ cc: '1', corp: '디와이파워', flr, kind, lines, cap: 1.1e11, rcept: flr });
  const Lf = (r, d, q, amt, w) => ({ r, d, q, amt, w });
  const out = F.grouped([mk('디와이', 'big', [Lf('장내매수(+)', '20261223', 3000, 2.907e7, ''), Lf('장내매수(+)', '20260617', 393, 5e6, '')]), mk('디와이파워', 'mx', [Lf('장내매수(+)', '20261223', 3000, 2.997e7, '')]), mk('주봉환', 'own', [Lf('장내매수(+)', '20261223', 3000, 2.907e7, '')]), mk('정해영', 'own', [Lf('장내매수(+)', '20260617', 393, 5e6, '')])]);
  ok('디와이파워 군집 인원', out.length === 1 && out[0].people === 2, out[0] && out[0].people);
  ok('디와이파워 금액 한 번', near(out[0].buy, 3.407e7), out[0].buy);
}
// 11) 대현 카드(군집): 123억, 준 사람 2명
{
  const a = 1771, Lf = (r, d, q, w) => ({ r, d, q, amt: Math.abs(q) * a, w });
  const mk = (flr, kind, lines) => ({ cc: '2', corp: '대현', flr, kind, lines, cap: 7.99e10, rcept: flr + kind });
  const o = F.grouped([mk('신윤황', 'own', [Lf('수증(+)', '20261218', 4695600, '')]), mk('신현균', 'own', [Lf('증여(-)', '20261218', -4695600, '')]),
    mk('신윤황', 'big', [Lf('증여(-)', '20261218', -4695600, '신현균'), Lf('수증(+)', '20261218', 4695600, '신윤황'), Lf('증여(-)', '20261218', -2267250, '정복희'), Lf('수증(+)', '20261218', 1133625, '신윤영'), Lf('수증(+)', '20261218', 1133625, '김용건')])]);
  ok('대현 카드 금액', near(o[0].gift, (4695600 + 2267250) * a), o[0].gift);
  ok('대현 카드 인원(준 사람)', o[0].people === 2, o[0].people);
}
// 12) 두 번째 해석기: 소유상황보고서 수량 대조 (같으면 통과, 다르면 잡아냄)
{
  const H = ['보고사유', '변동일*', '특정증권등의 종류', '변동 전', '증감', '변동 후', '취득/처분 단가**', '비 고'];
  const xml = '세부변동내역' + T([H, ['장내매수(+)', '2026년 02월 20일', '보통주', '500,000', '50,000', '550,000', '11,000', '-'], ['증여(-)', '2026년 02월 27일', '보통주', '550,000', '-20,000', '530,000', '-', '-']]);
  const d = C.parseDoc_('임원ㆍ주요주주특정증권등소유상황보고서', xml);
  ok('검증: 소유보고 일치', d.chk && d.chk.ok === true && d.chk.src.B === 50000 && d.chk.src.GO === 20000, d.chk);
  const bad = Object.assign({}, d, { l: [L('B', '장내매수(+)', '20260220', '', 5000, 11000)] });
  const chk = C.verifyDoc_('own', xml, bad);
  ok('검증: 수량 다름을 잡아냄', chk.ok === false && /매수/.test(chk.why), chk);
}

// 13) 두 번째 해석기: 사유 칸이 합쳐진 줄(rowspan)도 셈
{
  const H = ['보고사유', '변동일*', '특정증권등의 종류', '변동 전', '증감', '변동 후', '취득/처분 단가**', '비 고'];
  const xml = '세부변동내역' + T([H, ['장내매수(+)', '2026년 03월 02일', '보통주', '100', '10', '110', '9,000', '-'], ['2026년 03월 03일', '보통주', '110', '20', '130', '9,100', '-']]);
  const d = C.parseDoc_('임원ㆍ주요주주특정증권등소유상황보고서', xml);
  ok('검증: 합쳐진 사유 칸', d.chk && d.chk.src.B === 30, d.chk);
}

console.log(`회귀 테스트 ${pass}개 통과, ${fail}개 실패`);
if (fail) process.exit(1);
