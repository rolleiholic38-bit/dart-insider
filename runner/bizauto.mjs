// 손으로 쓴 요약이 없는 종목에 보여 줄 자동 발췌(사업보고서 원문 문장 그대로, 4줄 이내)
export function autoLines(src) {
  const pool = [...(src.own || []), ...(src.mix || [])].map(t => String(t).replace(/\s+/g, ' ').trim());
  const bad = /위험|헷지|헤지|점유율|자료가\s*없|편의를\s*위해|투자자|감사보고서|CAGR|공정가치|이자율|환율|소송|차입금|참조|참고|해당사항|아래\s*표|다음과\s*같|기재|작성|단위\s*:|※|^\(?\d+\)|^[가-하]\.|^\d+\)/;
  const key = /(제조|생산|판매|공급|개발|서비스|사업|제품|매출|플랫폼|솔루션|설비|부품|소재|의약|치료|게임|유통|건설|운영)/;
  const cand = pool.map((t, i) => ({ t: t.length > 170 ? t.slice(0, 168).replace(/\s\S*$/, '') + '…' : t, i, sc: (key.test(t) ? 2 : 0) + (/^(당사|회사|동사)/.test(t) ? 1 : 0) + (/\d+(\.\d+)?\s*%/.test(t) ? 1 : 0) }))
    .filter(o => o.t.length >= 25 && !bad.test(o.t));
  const seen = new Set();
  return cand.sort((a, b) => b.sc - a.sc || a.i - b.i).filter(o => { const k = o.t.slice(0, 20); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 4).sort((a, b) => a.i - b.i).map(o => o.t);
}
