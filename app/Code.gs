/**
 * DART 내부자 매수·증여 공시 앱 (Google Apps Script 웹 앱)
 *
 * 하는 일
 *  - 선택한 날짜(기본: 오늘)에 DART에 올라온 아래 공시 중 매수·증여가 있는 것을 모아서 보여 줍니다.
 *    · 주식등의대량보유상황보고서
 *    · 임원ㆍ주요주주특정증권등소유상황보고서
 *    · 임원ㆍ주요주주 특정증권등 거래계획보고서 (매수·취득·증여 계획)
 *    · 최대주주등소유주식변동신고서 (거래소공시)
 *  - 카드의 상세 버튼은 그 회사의 1년 매수·증여 일정표를 보여 줍니다.
 *  - 각 항목 오른쪽에 금액, 시가총액 대비 비율, 업종, 최근 1년 자기주식 취득결정·
 *    취득신탁계약 체결결정 여부, 최근 1년 내부자 매수+증여 합계를 띄웁니다.
 *
 * 데이터 출처
 *  - OpenDART (opendart.fss.or.kr): 공시검색, 공시원문, 기업개황, 임원ㆍ주요주주 소유보고
 *  - 네이버 금융: 시가총액, 현재가, 업종명 (공식 API가 아니어서 바뀌면 "-"로 표시됩니다)
 *
 * OpenDART 인증키는 앱 화면에서 직접 넣으면 이 스크립트의 "스크립트 속성"에만 저장됩니다.
 */

var CFG = {
  TZ: 'Asia/Seoul',
  BUDGET_MS: 270000,      // 한 번 실행할 때 쓰는 최대 시간(4.5분). Apps Script 제한은 6분.
  BATCH: 10,              // 동시에 보내는 요청 수
  LOOKBACK_DAYS: 365,     // 카드의 "1년 내" 기준
  SCHED_DAYS: 730,        // 상세 일정(주가 그래프·매수·증여 기록) 기간: 2년
  AUTO_FROM_HOUR: 7,      // 자동 갱신 시간대(한국 시간)
  AUTO_TO_HOUR: 21
};
var DART = 'https://opendart.fss.or.kr/api/';
var APP_VERSION = '01-02 v78';

/* ===================== 웹 앱 진입점 ===================== */

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('내부자 매수·증여')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** 처음 한 번 편집기에서 실행해 권한을 허용하고 캐시 시트를 만듭니다. */
function setup() {
  getSS_();
  setAuto(true);
  return '준비 완료. 10분마다 미리 읽어 두는 자동 갱신도 켰어요.';
}

/* ===================== 화면에서 부르는 함수 ===================== */

function appInfo() {
  return { hasKey: !!getProp_('DART_API_KEY'), today: ymd_(new Date()), auto: autoOn_(), ver: APP_VERSION };
}

function saveKey(key) {
  key = String(key || '').trim();
  if (!/^[0-9a-fA-F]{40}$/.test(key)) throw new Error('OpenDART 인증키는 영문·숫자 40자예요.');
  var r = UrlFetchApp.fetch(DART + 'company.json?crtfc_key=' + key + '&corp_code=00126380', { muteHttpExceptions: true });
  var j = JSON.parse(r.getContentText('UTF-8'));
  if (j.status !== '000') throw new Error('키 확인 실패: ' + j.message + ' (' + j.status + ')');
  PropertiesService.getScriptProperties().setProperty('DART_API_KEY', key);
  return true;
}

function removeKey() {
  PropertiesService.getScriptProperties().deleteProperty('DART_API_KEY');
  return true;
}

/** 저장된 결과만 읽습니다(빠름). */
function getData(ymd) {
  ymd = cleanYmd_(ymd);
  var s = store_('result');
  return s.get('r:' + ymd) || { ymd: ymd, items: [], updated: null, pending: null, empty: true };
}

/** 실제로 DART를 읽어 결과를 갱신합니다(최대 4.5분). 남은 일이 있으면 pending이 남습니다. */
function refresh(ymd, budgetMs) {
  ymd = cleanYmd_(ymd);
  var budget = Math.max(30000, Math.min(CFG.BUDGET_MS, Number(budgetMs) || CFG.BUDGET_MS));
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) {
    var cur = getData(ymd); cur.busy = true; return cur;
  }
  try {
    return runRefresh_(ymd, budget);
  } finally {
    lock.releaseLock();
  }
}

/** 자동 갱신(10분마다, 한국 시간 7~21시 평일) 켜기/끄기. 앱을 열면 미리 읽어 둔 결과가 바로 나옵니다. */
function setAuto(on) {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'scheduledRefresh') ScriptApp.deleteTrigger(t);
  });
  if (on) ScriptApp.newTrigger('scheduledRefresh').timeBased().everyMinutes(10).create();
  return autoOn_();
}

function scheduledRefresh() {
  if (!getProp_('DART_API_KEY')) return;
  var now = new Date();
  var h = Number(Utilities.formatDate(now, CFG.TZ, 'H'));
  var dow = Number(Utilities.formatDate(now, CFG.TZ, 'u')); // 1=월 ... 7=일
  if (dow > 5 || h < CFG.AUTO_FROM_HOUR || h > CFG.AUTO_TO_HOUR) return;
  refresh(ymd_(now));
}

/* ===================== 갱신 본체 ===================== */

var PV = 3; // 원문 해석 방식 버전. 바뀌면 다시 읽습니다. (3: 변동 전 '-'를 0으로)

function runRefresh_(ymd, budget) {
  var t0 = Date.now();
  budget = budget || CFG.BUDGET_MS;
  var left = function () { return budget - (Date.now() - t0); };
  pruneDaily_(ymd_(new Date()));
  var docs = store_('docs');     // d:접수번호 → 해석 결과 (영구)
  var corp = store_('corp');     // c:고유번호 → 기업개황 (영구), m:/t:/e:/y: → 일별
  var res = store_('result');
  var since = ymdShift_(ymd, -CFG.LOOKBACK_DAYS);
  var since2 = ymdShift_(ymd, -CFG.SCHED_DAYS);

  // 1) 그날 공시 목록 (지분공시 + 거래소공시의 최대주주등소유주식변동신고서)
  var targets = listDay_(ymd).filter(function (x) { return x.stock_code && kindOf_(x.report_nm); });

  // 2) 원문 읽기 (아직 안 읽은 것만). 최대주주 변경 공시도 같이.
  var need = targets.filter(function (x) { var d = docs.get('d:' + x.rcept_no); return needDoc_(d) || (d && !d.err && !d.chk); }) // 검증값이 없는 그날 공시도 다시 읽기
    .map(function (x) { return { n: x.rcept_no, nm: x.report_nm }; });
  var pendingDocs = readDocs_(need, docs, function () { return left() > 20000; });

  // 3) 매수·증여가 있는 것만
  var hits = [];
  targets.forEach(function (x) {
    var d = docs.get('d:' + x.rcept_no);
    if (!d) return;
    if (d.t === 'plan') { if (d.c === 'B' || d.c === 'G') hits.push({ x: x, d: d }); }
    else if (!Array.isArray(d.l)) return;
    // 매수·증여 줄이 있는 공시만 카드로(매도만 있는 공시는 빼요)
    else if ((d.l || []).some(function (l) { return l.c === 'B' && !NOTBUY_RE.test(l.r || ''); } ) || (d.l || []).some(function (l) { return l.c === 'GI' || l.c === 'GO'; })) hits.push({ x: x, d: d });
  });

  // 3-1) 같은 날 같은 보고자가 같은 회사에 같은 종류 보고서를 원본·정정으로 두 번 내면, 나중 것(정정본)만 남깁니다.
  (function () {
    var last = {};
    hits.forEach(function (h) { var k = h.x.corp_code + '|' + norm_(h.x.flr_nm) + '|' + (kindOf_(h.x.report_nm) || ''); if (!last[k] || h.x.rcept_no > last[k]) last[k] = h.x.rcept_no; });
    hits = hits.filter(function (h) { return last[h.x.corp_code + '|' + norm_(h.x.flr_nm) + '|' + (kindOf_(h.x.report_nm) || '')] === h.x.rcept_no; });
  })();

  // 4) 회사별 부가 정보: 기업개황(영구), 시세·자사주·임원 목록·1년 공시 목록(일별)
  var corps = {};
  hits.forEach(function (h) { corps[h.x.corp_code] = h.x.stock_code; });
  var codes = Object.keys(corps);
  var jobs = [];
  codes.forEach(function (cc) {
    if (!corp.get('c:' + cc)) jobs.push({ k: 'c:' + cc, f: 'company', cc: cc });
    var mk = corp.get('m:' + corps[cc] + ':' + ymd);
    // 시총은 그날 처음 읽고, 오늘 날짜면 1시간마다 다시 읽습니다.
    if (!mk || (ymd === ymd_(new Date()) && !(Date.now() - (mk.t || 0) < 3600000))) jobs.push({ k: 'm:' + corps[cc] + ':' + ymd, f: 'market', sc: corps[cc] });
    if (!corp.get('t2:' + cc + ':' + ymd)) jobs.push({ k: 't2:' + cc + ':' + ymd, f: 'treasury', cc: cc });
    var el = corp.get('e:' + cc + ':' + ymd);
    if (!el) jobs.push({ k: 'e:' + cc + ':' + ymd, f: 'elestock', cc: cc });
    if (!corp.get('px2:' + corps[cc] + ':' + ymd)) jobs.push({ k: 'px2:' + corps[cc] + ':' + ymd, f: 'price', sc: corps[cc] });
  });
  var pendingInfo = 0;
  for (var j = 0; j < jobs.length; j += CFG.BATCH) {
    if (left() < 15000) { pendingInfo = jobs.length - j; break; }
    runJobs_(jobs.slice(j, j + CFG.BATCH), ymd, corp);
  }
  // 1년 공시 목록: 회사별로 한 번 받아 두고, 다음 날부터는 그 뒤에 올라온 것만 더 받습니다.
  // (그날 공시는 목록에 없어도 yearRows_가 바로 더합니다.)
  codes.forEach(function (cc) {
    var y = corp.get('yl:' + cc);
    if (y && (!Array.isArray(y.l) || y.from > since2)) y = null;
    if (y && y.upto >= ymdShift_(ymd, -1)) return;
    if (left() < 15000) { pendingInfo++; return; }
    try {
      var add = yearList_(cc, y ? y.upto : since2, ymd);
      var l = y ? y.l : [], seenN = {};
      l.forEach(function (r) { seenN[r.n] = 1; });
      add.forEach(function (r) { if (!seenN[r.n]) l.push(r); });
      var keepFrom = ymdShift_(ymd, -CFG.SCHED_DAYS - 30);
      l = l.filter(function (r) { return r.d >= keepFrom; });
      corp.set('yl:' + cc, { from: y ? Math.max(Number(y.from), Number(keepFrom)) + '' : since2, upto: ymdShift_(ymd, -1), l: l });
    } catch (e) {
      if (/한도/.test(e.message)) throw e;
      pendingInfo++;
    }
  });
  corp.flush();

  // 4-3) 종목설명 미리 받아 두기 (6시간 캐시)
  codes.forEach(function (cc) {
    if (left() < 25000) return;
    var sc = corps[cc], has = null;
    try { has = CacheService.getScriptCache().get('pf7:' + sc); } catch (e) { return; }
    if (!has) { try { getProfile(sc); } catch (e) {} }
  });

  // 5) 1년 내 공시 원문 (회사별 누적·일정표용)
  var needIns = [], seen = {};
  codes.forEach(function (cc) {
    (yearRows_(cc, ymd, since2, corp, targets) || []).forEach(function (r) {
      var want = r.k !== 'plan' || r.d >= ymdShift_(ymd, -120); // 거래계획은 최근 4달 것만(아직 진행 중일 수 있는 것)
      if (want && !seen[r.n] && needDoc_(docs.get('d:' + r.n))) { seen[r.n] = 1; needIns.push({ n: r.n, nm: r.nm }); }
    });
  });
  var pendingIns = readDocs_(needIns, docs, function () { return left() > 10000; });
  // 자사주 취득결정·신탁계약: 금액을 원문에서 읽습니다(상세 일정의 노란 막대).
  var needTr = [];
  codes.forEach(function (cc) {
    (corp.get('t2:' + cc + ':' + ymd) || []).forEach(function (r) { var d = docs.get('d:' + r.n); if (!d || (d.err && d.err < 3)) needTr.push(r.n); });
  });
  pendingIns += readTrDocs_(needTr, docs, function () { return left() > 8000; });

  // 6) 결과 만들기
  var items = hits.map(function (h) { return buildItem_(h.x, h.d, ymd, since, corp, docs, targets); });

  // 상세 일정을 회사별로 미리 만들어 둡니다(작은 시트 + 6시간 캐시).
  var sched = store_('sched');
  codes.forEach(function (cc) {
    var o = buildSchedule_(cc, corps[cc], ymd, corp, docs, targets, false);
    if (o.pending) return;
    var key = 'sc2:' + cc + ':' + ymd;
    if (sched.set(key, o)) cachePut_(key, o);
  });
  sched.flush();
  var out = {
    ymd: ymd,
    updated: Utilities.formatDate(new Date(), CFG.TZ, 'yyyy-MM-dd HH:mm'),
    scanned: targets.length,
    items: items,
    verify: verifyList_(targets, docs, items),
    ck: 2, // 최대주주변경 공시를 담은 결과
    rv: INST_V, // 카드 계산 규칙 버전(바뀌면 지난 날짜도 다시 만듭니다)
    fxh: FIXH, // 사용자가 고른 값 묶음(바뀌면 그 날짜를 다시 만듭니다)
    pending: (pendingDocs + pendingInfo + pendingIns) ? { docs: pendingDocs, info: pendingInfo, insider: pendingIns } : null,
    failed: targets.filter(function (x) { var d = docs.get('d:' + x.rcept_no); return d && d.err; }).length,
    failedList: targets.filter(function (x) { var d = docs.get('d:' + x.rcept_no); return d && d.err; }).map(function (x) {
      var d = docs.get('d:' + x.rcept_no);
      return { rcept: x.rcept_no, corp: x.corp_name, report: x.report_nm.replace(/\s+/g, ' ').trim(), flr: x.flr_nm, tries: d.err };
    })
  };
  res.set('r:' + ymd, out);
  res.flush();
  return out;
}

var PV_PLAN = 7; // 거래계획보고서 해석 버전 (7: '직전 6개월 세부거래내역' 표를 계획으로 읽지 않음)
var PV_BIG = 8; // 5: 변동 전 '-'·비고 칸 사유 · 6: 검증에서 신규선임·임원퇴임·신규상장 줄 건너뜀 · 7: 취득자금 표를 사람별로(per) · 8: 차입금의 경우 대출 목록(loans)
var PV_MX = 4;  // 최대주주등소유주식변동신고서 해석 버전(표 맨 위 성명 읽기)
function docVer_(t) { return t === 'chg' ? PV_CHG : t === 'plan' ? PV_PLAN : t === 'big' ? PV_BIG : t === 'mx' ? PV_MX : PV; }
function needDoc_(d) { return !d || (d.err ? d.err < 6 : d.v !== docVer_(d.t) || stalePx_(d)); } // 못 받은 원문은 여섯 번까지 다시
// 단가 칸 "취득 1,023"·"2,567.5( )"를 못 읽던 예전 해석: 단가 없는 매수·매도 줄이 있는 소유보고·대량보유는 한 번 다시 읽습니다(pp 2).
function stalePx_(d) {
  // 같은 사람이 같은 수량을 팔고 산 공시(합계 변동 0)는 새 규칙으로 한 번 다시 읽습니다.
  if (d && !d.err && (d.pp || 0) < 6 && (d.t === 'own' || d.t === 'big' || d.t === 'mx') && net0_(d.l).length) return true;
  if (!d || d.err || d.pp >= 5 || (d.t !== 'own' && d.t !== 'big')) return false;
  if ((d.l || []).some(function (l) { return (l.c === 'B' || l.c === 'S') && !l.p; })) return true;
  // "시간외매매(+)"처럼 매수·매도로 못 읽고 남긴 줄이 있던 공시도 한 번 다시 읽습니다.
  return !!(d.chk && ((d.chk.src && d.chk.src.X > 0) || d.chk.ok === false)); // 못 읽은 줄이 있거나 두 해석이 달랐던 공시
}

/** 원문을 묶음으로 읽어 해석해 둡니다. 시간이 모자라면 남은 개수를 돌려줍니다. */
function readDocs_(list, docs, ok) {
  var pending = 0;
  for (var i = 0; i < list.length; i += CFG.BATCH) {
    if (!ok()) { pending = list.length - i; break; }
    var chunk = list.slice(i, i + CFG.BATCH);
    var texts = fetchDocs_(chunk.map(function (c) { return c.n; }));
    chunk.forEach(function (c) {
      var txt = texts[c.n];
      var old = docs.get('d:' + c.n);
      var parsed = txt == null
        ? { t: kindOf_(c.nm) || 'own', err: (old && old.err ? old.err : 0) + 1, l: [] }
        : parseDoc_(c.nm, txt);
      docs.set('d:' + c.n, parsed);
    });
  }
  docs.flush();
  return pending;
}

/** 자사주 취득결정·신탁계약 원문 → { t: 'tr', amt } */
function readTrDocs_(list, docs, ok) {
  var pending = 0;
  for (var i = 0; i < list.length; i += CFG.BATCH) {
    if (!ok()) { pending = list.length - i; break; }
    var chunk = list.slice(i, i + CFG.BATCH);
    var texts = fetchDocs_(chunk);
    chunk.forEach(function (n) {
      var txt = texts[n], old = docs.get('d:' + n);
      docs.set('d:' + n, txt == null ? { t: 'tr', err: (old && old.err ? old.err : 0) + 1 } : { t: 'tr', amt: parseTr_(tables_(txt)), v: 1 });
    });
  }
  docs.flush();
  return pending;
}

/** 취득예정금액(취득결정) 또는 계약금액(신탁계약) */
function parseTr_(tables) {
  var best = null;
  tables.forEach(function (rows) {
    rows.forEach(function (cells, i) {
      if (best) return;
      var li = -1;
      for (var k = 0; k < cells.length; k++) if (/(취득\s*예정\s*금액|계약\s*금액)/.test(cells[k].replace(/\s+/g, ''))) { li = k; break; }
      if (li < 0) return;
      var pick = function (cs, from) { var m = 0; for (var j = from; j < cs.length; j++) { var v = num_(cs[j]); if (v && v > m) m = v; } return m; };
      var v = pick(cells, li + 1);
      if (!v && rows[i + 1]) v = pick(rows[i + 1], 0);
      if (v >= 1e6) best = v;
    });
  });
  return best;
}

/** 회사의 1년 공시 목록 (+ 아직 목록에 안 들어온 그날 공시) */
function yearRows_(cc, ymd, since, corp, targets) {
  var y = corp.get('yl:' + cc);
  if (!y || !Array.isArray(y.l) || y.from > since) return null;
  var rows = y.l.filter(function (r) { return r.d >= since && r.d <= ymd; });
  (targets || []).forEach(function (t) {
    if (t.corp_code === cc && kindOf_(t.report_nm) && !rows.some(function (r) { return r.n === t.rcept_no; }))
      rows.push({ n: t.rcept_no, d: ymd, nm: t.report_nm, f: t.flr_nm, k: kindOf_(t.report_nm) });
  });
  return rows;
}

function yearList_(cc, since, ymd) {
  var out = [];
  ['D', 'I'].forEach(function (ty) {
    var page = 1;
    while (true) {
      var j = dartJson_('list.json', { corp_code: cc, bgn_de: since, end_de: ymd, pblntf_ty: ty, page_no: page, page_count: 100 });
      if (j.status === '013') break;
      (j.list || []).forEach(function (x) {
        var k = kindOf_(x.report_nm);
        if (k) out.push({ n: x.rcept_no, d: x.rcept_dt, nm: x.report_nm, f: x.flr_nm, k: k });
      });
      if (page >= Number(j.total_page || 1)) break;
      page++;
    }
  });
  return out;
}

function runJobs_(jobs, ymd, corp) {
  var since = ymdShift_(ymd, -CFG.LOOKBACK_DAYS);
  var since2 = ymdShift_(ymd, -CFG.SCHED_DAYS);
  var reqs = [];
  jobs.forEach(function (jb) {
    if (jb.f === 'company') reqs.push(dartReq_('company.json', { corp_code: jb.cc }));
    if (jb.f === 'elestock') reqs.push(dartReq_('elestock.json', { corp_code: jb.cc }));
    if (jb.f === 'treasury') reqs.push(dartReq_('list.json', { corp_code: jb.cc, bgn_de: since2, end_de: ymd, pblntf_ty: 'B', page_count: 100 }));
    if (jb.f === 'price') reqs.push(priceReq_(jb.sc, since2, ymd));
    if (jb.f === 'market') reqs.push({ url: 'https://finance.naver.com/item/main.naver?code=' + jb.sc, muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0' } });
  });
  var rs = UrlFetchApp.fetchAll(reqs);
  rs.forEach(function (r, i) {
    var jb = jobs[i];
    try {
      if (jb.f === 'price') {
        var px = parsePrice_(r.getContentText('UTF-8'), since2, ymd);
        if (!px.length) px = fchartPrice_(jb.sc, since2, ymd);
        if (px.length) corp.set(jb.k, px);
        return;
      }
      if (jb.f === 'market') {
        var m = parseNaver_(r.getContentText('EUC-KR'));
        if (!m.cap) m = naverMobile_(jb.sc, m);
        m.t = Date.now();
        m.at = Utilities.formatDate(new Date(), CFG.TZ, 'MM/dd HH:mm');
        var prev = corp.get(jb.k);
        if (!m.cap && prev && prev.cap) { prev.t = m.t; m = prev; }
        corp.set(jb.k, m);
        return;
      }
      var j = JSON.parse(r.getContentText('UTF-8'));
      if (j.status !== '000' && j.status !== '013') {
        if (j.status === '020') throw new Error('OpenDART 하루 요청 한도를 넘었어요.');
        return;
      }
      if (jb.f === 'company') {
        corp.set(jb.k, { n: j.corp_name, s: j.stock_code, ic: j.induty_code, cls: j.corp_cls });
      } else if (jb.f === 'elestock') {
        var list = (j.list || []).map(function (x) {
          return { n: x.rcept_no, d: String(x.rcept_dt || '').replace(/-/g, ''), r: x.repror, o: x.isu_exctv_ofcps, m: x.isu_main_shrholdr };
        }).filter(function (x) { return x.d >= since; });
        corp.set(jb.k, { at: Date.now(), l: list });
      } else if (jb.f === 'treasury') {
        var hit = (j.list || []).filter(function (x) {
          var nm = norm_(x.report_nm);
          return nm.indexOf('자기주식취득결정') >= 0 || nm.indexOf('자기주식취득신탁계약체결결정') >= 0;
        }).map(function (x) { return { nm: x.report_nm.replace(/\s+/g, ' '), d: x.rcept_dt, n: x.rcept_no }; });
        corp.set(jb.k, hit);
      }
    } catch (e) {
      if (/한도/.test(e.message)) throw e;
    }
  });
}

var KIND_LABEL = { chg: '최대주주변경',  own: '소유보고', big: '대량보유', mx: '최대주주변동', plan: '거래계획' };

function buildItem_(x, d, ymd, since, corp, docs, targets) {
  var cc = x.corp_code;
  var c = corp.get('c:' + cc) || {};
  var m = corp.get('m:' + x.stock_code + ':' + ymd) || {};
  var t2 = corp.get('t2:' + cc + ':' + ymd);
  var t = t2 == null ? null : t2.filter(function (r) { return String(r.d || '').replace(/[^\d]/g, '') >= since; });
  var e0 = corp.get('e:' + cc + ':' + ymd);
  // 현재가: 네이버 화면 → 1년 일별 종가의 마지막 값 → 시가총액 ÷ 발행주식 총수
  var pxs = corp.get('px2:' + x.stock_code + ':' + ymd);
  var price = m.price || (pxs && pxs.length ? pxs[pxs.length - 1][1] : null) ||
    (m.cap && d.scale && d.scale.total ? Math.round(m.cap / d.scale.total) : null);
  var pAt = priceFn_(pxs, price, x.stock_code); // 단가 없는 거래는 공시일 종가로 추정(우선주는 그 우선주 종가)
  // 같은 날 같은 회사의 다른 공시(대량보유·최대주주변동)에 더 자세한 주식 종류가 적혀 있으면 그것으로 우선주를 고릅니다(아모레퍼시픽홀딩스: 소유보고 "우선주", 대량보유 "전환될주식")
  var bestK = {}, bestD = {};
  (targets || []).filter(function (t) { return t.corp_code === cc; }).forEach(function (t) { var dd = docs.get('d:' + t.rcept_no); ((dd && dd.l) || []).forEach(function (l) { var kk = (l.d || '') + '|' + Math.abs(l.q || 0); if (prefSpec_(l.k) > prefSpec_(bestK[kk])) bestK[kk] = l.k; if (prefSpec_(l.k) > prefSpec_(bestD[l.d || ''])) bestD[l.d || ''] = l.k; }); });
  // 수량이 같은 줄이 없으면(최대주주변동의 합계 줄 136.9만주 등) 같은 날 가장 자세한 우선주 종류로
  pAt.best = function (d, q) { var a = bestK[String(d || '') + '|' + q], b = bestD[String(d || '')]; return (prefSpec_(b) > prefSpec_(a) ? b : a) || null; };
  var pDay = pAt(ymd);

  // 이 공시의 금액
  var buy = 0, gift = 0, est = false, lines = [], inst = null;
  if (d.t !== 'plan') {
    (d.l || []).forEach(function (l) {
      if (l.c === 'S' || (l.c === 'B' && NOTBUY_RE.test(l.r || ''))) return; // 카드에는 매수·증여 줄만
      var lp = l.p, cl = pAt.strict(l.d || ymd);
      if (lp && cl && (lp > cl * 60 || lp * 60 < cl || (lp === Math.abs(l.q) && (lp > cl * 3 || lp * 3 < cl)))) lp = null; // 단가 점검(그날 종가와 60배 넘게 다르면 종가로: 두 줄이 붙은 단가는 수천 배)
      var kb = pAt.best(l.d || ymd, Math.abs(l.q)), kk = prefSpec_(kb) > prefSpec_(l.k) ? kb : l.k;
      var p = lp || (PREF_RE.test(kk || '') && !/보통/.test(kk) ? pAt.pref(kk, l.d || ymd) : null) || pDay;
      lines.push({ r: l.r, d: l.d, w: l.w || '', q: l.q, p: lp, amt: p ? Math.abs(l.q) * p : null });
    });
    // 한 공시 안에서도 증여는 주는 쪽·받는 쪽이 같이 나올 수 있어 일정 계산과 같은 방식으로 셉니다.
    var one = events_([{ n: x.rcept_no, d: ymd, f: x.flr_nm, k: d.t }], docs, pAt, false, true);
    buy = one.buy; gift = one.gift; est = one.est;
    var rr = one.list.filter(function (e) { return e.c === 'R'; });
    if (rr.length) inst = { w: rr[0].w, b: rr[0].b, a: rr[0].a, dq: rr[0].dq || null };
  } else {
    var amtP = d.amt || ((d.q && (d.p || pDay)) ? d.q * (d.p || pDay) : null);
    if (!d.amt && !d.p) est = true;
    if (d.c === 'B') buy = amtP || 0; else gift = amtP || 0;
  }
  var amount = buy + gift;

  var who = null;
  if (e0 && Array.isArray(e0.l)) e0.l.forEach(function (r) { if (r.n === x.rcept_no) who = r; });

  // 누적: 최근 1년, 그 전 1년(1~2년 전). 거래일 기준으로 나눕니다.
  var ins = null, ins2 = null;
  var since2 = ymdShift_(ymd, -CFG.SCHED_DAYS);
  var rows = yearRows_(cc, ymd, since2, corp, targets);
  if (rows) {
    var ev = events_(rows, docs, pAt, false, true); // 기관 대량보유는 합계에서 뺍니다
    var shares = (d.scale && d.scale.total) || (m.cap && pDay ? m.cap / pDay : null);
    var sum = function (from, to) {
      var o = { buy: 0, gift: 0, n: 0, top: 0, topW: '', giftPct: shares ? 0 : null, buyPct: shares ? 0 : null }, per = {};
      ev.list.forEach(function (e) {
        if (!e.d || e.d < from || e.d >= to || e.c === 'R') return;
        o.n++;
        if (e.c === 'B') { o.buy += e.amt || 0; if (shares && e.q) o.buyPct += e.q / shares * 100; var k = personKey_(e.w); per[k] = (per[k] || 0) + (e.amt || 0); if (per[k] > o.top) { o.top = per[k]; o.topW = e.w; } }
        else {
          o.gift += e.amt || 0;
          // 증여 비율은 증여한 날의 시총(그날 종가 × 주식 수)으로: 금액 ÷ 그날 시총 = 주식 수 ÷ 전체 주식 수
          if (shares && e.q) o.giftPct += e.q / shares * 100;
        }
      });
      o.total = o.buy + o.gift;
      return o;
    };
    var a1 = sum(since, '99999999'), a2 = sum(since2, since);
    // 아직 끝나지 않은 거래계획도 고강도 판단에 넣습니다(계획 기간에 이미 산·준 만큼은 빼서 두 번 세지 않음).
    var pa = planAdd_(rows, docs, ev.list, ymd, pAt, shares);
    ins = { buy: a1.buy, gift: a1.gift, total: a1.total, est: ev.est, done: ev.done, all: ev.all, n: a1.n, top: a1.top, topW: a1.topW, giftPct: a1.giftPct, buyPct: a1.buyPct,
      planBuy: pa.buy, planGift: pa.gift, planBuyPct: pa.buyPct, planGiftPct: pa.giftPct, planTop: pa.top, planTopW: pa.topW };
    ins2 = { buy: a2.buy, gift: a2.gift, total: a2.total, n: a2.n, from: since2, to: ymdShift_(since, -1) };
  }

  return {
    rcept: x.rcept_no,
    cc: cc,
    corp: x.corp_name,
    code: x.stock_code,
    mkt: { Y: '코스피', K: '코스닥', N: '코넥스' }[x.corp_cls] || '',
    report: x.report_nm.replace(/\s+/g, ' ').trim(),
    flr: x.flr_nm,
    ofcps: who ? (who.o || '') : '',
    major: who ? (who.m || '') : '',
    kind: d.t,
    plan: d.t === 'plan' ? { c: d.c, q: d.q || null, p: d.p || null, amt: d.amt || null, per: d.per || '', pur: d.pur || '', typ: d.typ || '', scale: d.scale || null, who: d.who || [] } : null,
    err: d.err ? 1 : 0,
    fund: inst ? null : buyerFund_(d, x.flr_nm),
    inst: inst,
    lines: lines,
    buy: buy, gift: gift, amount: amount, est: est,
    cap: m.cap || null,
    capAt: m.at || '',
    ratio: m.cap && amount ? amount / m.cap * 100 : null,
    sector: m.sector || ksic_(c.ic) || '',
    ksic: c.ic || '',
    treasury: t == null ? null : { has: t.length > 0, last: t[0] || null, n: t.length },
    ins: ins,
    ins2: ins2
  };
}

/**
 * 1년치 공시(소유보고·대량보유·최대주주변동)의 매수·증여 줄을 하나의 일정으로 모읍니다.
 * 같은 거래가 여러 공시에 나오거나 정정공시로 다시 나오면 한 번만 셉니다
 * (사람·날짜·수량이 같은 거래는 공시마다 센 개수 중 가장 큰 수만큼만 인정).
 * 증여는 주는 쪽과 받는 쪽이 둘 다 보고하므로 날짜·수량이 같은 증여는 한 건으로 봅니다.
 */
// 아직 끝나지 않은 거래계획의 남은 수량·금액(매수 계획, 증여는 주는 쪽 계획만)
function planDates_(per, fallback) {
  var ds = [], re = /(\d{4})\D{1,3}(\d{1,2})\D{1,3}(\d{1,2})/g, m;
  while ((m = re.exec(String(per || '')))) ds.push(m[1] + pad2_(m[2]) + pad2_(m[3]));
  return { a: ds[0] || fallback, b: ds[ds.length - 1] || '' };
}
// 계획서의 "수증자 : 갑, 을" / "증여자:병" 같은 상대방 칸에서 이름만 뽑습니다.
function planNames_(who) {
  var out = [];
  (who || []).forEach(function (s) {
    String(s || '').replace(/(수증자|증여자|상대방|거래상대방)\s*[:：]?/g, ',').split(/[,，、\/]|\s외\s|\s및\s/).forEach(function (x) {
      x = x.replace(/외\s*\d+\s*인|등$|\(.*?\)/g, '').trim(); if (x.length >= 2) out.push(personKey_(x));
    });
  });
  return out;
}
function planAdd_(rows, docs, list, ymd, price, shares) {
  var o = { buy: 0, gift: 0, buyPct: 0, giftPct: 0, top: 0, topW: '' }, per = {};
  // 같은 증여를 주는 쪽·받는 쪽이 다 계획을 내면 주는 쪽만, 받는 쪽만 냈으면 받는 쪽 계획을 셉니다.
  // 같은 증여인지는 수량이 같거나(1:1), 주는 쪽 계획의 수증자에 받는 쪽이 있거나, 받는 쪽 계획의 증여자가 주는 쪽인 것으로 봅니다(1명이 여러 명에게 나눠 준 경우).
  var giveQ = {}, givers = [];
  (rows || []).forEach(function (r) {
    var d = r.k === 'plan' && docs.get('d:' + r.n);
    if (d && !d.err && d.t === 'plan' && d.c === 'G' && !/수증|\(\+\)/.test(d.typ || '')) { giveQ[d.q] = 1; givers.push({ f: personKey_(r.f), to: planNames_(d.who) }); }
  });
  (rows || []).forEach(function (r) {
    if (r.k !== 'plan') return;
    var d = docs.get('d:' + r.n);
    if (!d || d.err || d.t !== 'plan' || !d.q) return;
    var pd = planDates_(d.per, r.d);
    if (pd.b ? pd.b < ymd : r.d < ymdShift_(ymd, -60)) return; // 끝난 계획
    var isG = d.c === 'G', recv = isG && /수증|\(\+\)/.test(d.typ || '');
    if (recv) {
      var me = personKey_(r.f), from = planNames_(d.who);
      if (giveQ[d.q] || givers.some(function (g) { return g.to.indexOf(me) >= 0 || from.indexOf(g.f) >= 0; })) return; // 주는 쪽 계획이 따로 있으면 받는 쪽은 세지 않음
    }
    // 이 계획에 나오는 사람: 낸 사람과 상대방(증여는 실제 거래 줄이 "주는 사람 → 받는 사람"으로 적힘)
    var who = isG ? [personKey_(r.f)].concat(planNames_(d.who)) : (d.who && d.who.length ? d.who : [r.f]).map(personKey_);
    var used = 0;
    (list || []).forEach(function (e) {
      if (e.c !== (isG ? 'G' : 'B') || !e.d || e.d < pd.a || (pd.b && e.d > pd.b)) return;
      var w = isG ? personKey_(e.w) : personKey_(String(e.w || '').split('→')[0]);
      if (who.some(function (k) { return k && (w === k || w.indexOf(k) >= 0); })) used += e.q || 0;
    });
    var rem = Math.max(0, d.q - used); if (!rem) return;
    var p = price(r.d), amt = d.amt ? d.amt * rem / d.q : (p ? rem * p : 0);
    if (isG) { o.gift += amt; if (shares) o.giftPct += rem / shares * 100; }
    else {
      o.buy += amt; if (shares) o.buyPct += rem / shares * 100;
      var k = who[0] || ''; per[k] = (per[k] || 0) + amt; if (per[k] > o.top) { o.top = per[k]; o.topW = (d.who && d.who[0]) || r.f; }
    }
  });
  return o;
}
function dayNum_(d) { d = String(d || ''); return Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) / 86400000; }
var PXBAD_ = []; // 단가 점검에 걸린 거래(업데이트 로그용)
function events_(rows, docs, price, withSell, instRatio) {
  var done = 0, buys = {}, gifts = {}, sells = {}, ratios = [];
  rows.forEach(function (r) {
    if (r.k === 'plan') return;
    var d = docs.get('d:' + r.n);
    if (!d || d.err) return;
    done++;
    // 기관의 대량보유보고서: 매일 거래 대신 공시일의 보유비율 변화 한 줄
    if (instRatio && r.k === 'big' && isInst_(r.f)) {
      if (d.ratio) ratios.push({ d: r.d, w: r.f, c: 'R', b: d.ratio.b, a: d.ratio.a, n: r.n, src: '대량보유' });
      return;
    }
    var cnt = {}, instQ = {};
    (d.l || []).forEach(function (l) {
      if (l.c === 'S' && !withSell) return;
      if (l.c === 'B' && l.r && NOTBUY_RE.test(l.r)) return; // 예전에 매수로 읽힌 선택권 행사 등
      // 대량보유·최대주주변동에서 변동 전 0주이고 단가가 없는 줄은 '처음 적힌 보유분'이지 매수가 아닙니다.
      if ((r.k === 'mx' || r.k === 'big') && (l.c === 'B' || l.c === 'S') && l.b === 0 && !l.p) return;
      // 회사가 낸 신고서에서 줄의 이름을 못 읽었으면, 보고 회사 이름을 거래자로 쓰지 않습니다.
      var lw = l.w || (r.k === 'mx' ? '' : r.f);
      // 줄의 이름이 기관(국민연금 등)이면 매수·매도로 세지 않고 보유 변화 한 줄로
      if (instRatio && lw && isInst_(lw) && l.c !== 'GI' && l.c !== 'GO') { instQ[lw] = (instQ[lw] || 0) + l.q; return; }
      if (!lw && r.k === 'mx') lw = '최대주주 등(이름 확인 필요)';
      var q = Math.abs(l.q);
      var isGift = l.c === 'GI' || l.c === 'GO';
      var key = isGift ? l.d + '|' + q : personKey_(lw) + '|' + l.d + '|' + q;
      var pool = l.c === 'S' ? sells : buys;
      var slot = isGift ? (gifts[key] = gifts[key] || { e: null, ci: 0, co: 0, give: '', take: '' }) : (pool[key] = pool[key] || { e: null, c: 0 });
      var ck = (isGift ? l.c : l.c === 'S' ? 'S' : 'B') + '#' + key;
      cnt[ck] = (cnt[ck] || 0) + 1;
      if (isGift) {
        if (l.c === 'GI') { slot.ci = Math.max(slot.ci, cnt[ck]); if (!slot.take) slot.take = lw; }
        else { slot.co = Math.max(slot.co, cnt[ck]); if (!slot.give) slot.give = lw; }
      } else slot.c = Math.max(slot.c, cnt[ck]);
      if (withSell) { slot.ns = slot.ns || []; if (slot.ns.indexOf(r.n) < 0) slot.ns.push(r.n); }
      if (!slot.e) { slot.e = { rd: r.d, d: l.d || r.d, w: lw, q: q, p: l.p || null, src: KIND_LABEL[r.k] || '', n: r.n, ra: d.ratio && d.ratio.a != null ? d.ratio.a : null }; if (PREF_RE.test(l.k || '') && !/보통/.test(l.k)) slot.e.kp = l.k; }
      else if (prefSpec_(l.k) > prefSpec_(slot.e.kp) && !/보통/.test(l.k)) slot.e.kp = l.k; // 같은 거래가 여러 공시에 나오면 더 자세한 주식 종류로
      else {
        if (!slot.e.p && l.p) slot.e.p = l.p;
        if (r.k === 'own' && slot.e.src !== '소유보고') { slot.e.src = '소유보고'; slot.e.n = r.n; }
      }
    });
    Object.keys(instQ).forEach(function (w) {
      // 기관의 소유상황보고서·최대주주변동: 지분 변화가 1%p 미만이면 적지 않습니다(비율을 모르면 적지 않음).
      if (r.k !== 'big' && !(d.ratio && d.ratio.b != null && Math.abs(d.ratio.a - d.ratio.b) >= 1)) return;
      ratios.push({ d: r.d, w: w, c: 'R', b: d.ratio ? d.ratio.b : null, a: d.ratio ? d.ratio.a : null, dq: instQ[w], n: r.n, src: KIND_LABEL[r.k] || '' });
    });
  });
  // 같은 사람·같은 수량의 매수(매도)가 다른 공시에 며칠 차이로 또 실리면(대량보유 9/28, 최대주주변동 9/30, 체결일·결제일 차이 등) 한 번만.
  // 같은 종류 보고서끼리도(소유보고 11/20·11/26 정정) 묶되, 둘 다 단가가 있고 서로 다르면 다른 거래로 봅니다.
  // 최대주주변경 공시는 변경일을 적어 실제 거래일과 열흘 넘게 차이 나므로 30일 안까지(드림인사이트 케이 바이오테크 조합 11/20 ↔ 12/01).
  // 단가가 적힌 쪽, 그다음 이른 날짜를 남깁니다.
  [buys, sells].forEach(function (pool) {
    var by = {};
    // 묶는 기준은 그날 그 사람의 수량 합계(한 공시는 1,000주 두 줄, 다른 공시는 2,000주 한 줄로 적어도 같은 거래: 현대건설 윤영준). 이름은 아래 nameNear_로(오타 한 글자: 선앤엘/선앨엘)
    Object.keys(pool).forEach(function (k) { var e = pool[k].e, g = String(pool[k].c * e.q); (by[g] = by[g] || []).push(k); });
    Object.keys(by).forEach(function (g) {
      var ks = by[g]; if (ks.length < 2) return;
      ks.sort(function (a, b) { var x = pool[a].e, y = pool[b].e; return (y.p ? 1 : 0) - (x.p ? 1 : 0) || (x.d < y.d ? -1 : 1); });
      var kept = [];
      ks.forEach(function (k) {
        var e = pool[k].e, dup = kept.some(function (j) { var f = pool[j].e; return f.n !== e.n && nameNear_(f.w, e.w) && (f.src !== e.src || !(f.p && e.p && Math.abs(f.p - e.p) > f.p * 0.01)) && Math.abs(dayNum_(f.d) - dayNum_(e.d)) <= (f.src === '최대주주변경' || e.src === '최대주주변경' ? 30 : 7); });
        if (dup) { // 지우는 쪽 공시도 남기는 거래의 출처로 둡니다(그 공시의 취득자금·차입금을 이 거래에 맞출 수 있게: 우림피티에스 한민주)
          var j0 = kept.filter(function (j) { var f = pool[j].e; return f.n !== e.n && Math.abs(dayNum_(f.d) - dayNum_(e.d)) <= 7; })[0];
          if (j0 && withSell) { var ns0 = pool[j0].ns || (pool[j0].ns = [pool[j0].e.n]); (pool[k].ns || [e.n]).forEach(function (x) { if (ns0.indexOf(x) < 0) ns0.push(x); }); }
          delete pool[k];
        } else kept.push(k);
      });
    });
  });
  // 이름이 달라도(회사 이름 변경 등: 애드바이오텍 → 바이오비쥬) 같은 수량(1만주 이상)을 45일 안에 산 공시 둘이
  // 거래 뒤 보유비율이나 단가까지 똑같으면 같은 주식 덩어리의 같은 거래로 봅니다. 단가 있는 쪽, 그다음 이른 쪽을 남깁니다.
  [buys, sells].forEach(function (pool) {
    var ks = Object.keys(pool).filter(function (k) { var e = pool[k].e; return e && e.q >= 10000; });
    ks.sort(function (a, b) { var x = pool[a].e, y = pool[b].e; return (y.p ? 1 : 0) - (x.p ? 1 : 0) || (x.d < y.d ? -1 : 1); });
    var kept = [];
    ks.forEach(function (k) {
      var e = pool[k].e;
      // 보유비율이 같거나, 둘 다 단가가 적혀 있고 같으면(0.5% 안, 날짜는 3일 이상 차이: 같은 날 두 사람이 똑같이 산 군집매수는 따로) 같은 덩어리
      var j = kept.filter(function (j) { var f = pool[j].e, dd = Math.abs(dayNum_(f.d) - dayNum_(e.d)); if (f.n === e.n || f.q !== e.q || dd > 45) return false;
        return (f.ra != null && e.ra != null && Math.abs(f.ra - e.ra) < 0.005) || (f.p && e.p && Math.abs(f.p - e.p) <= f.p * 0.005 && dd >= 3); })[0];
      if (j) {
        if (withSell) { var ns0 = pool[j].ns || (pool[j].ns = [pool[j].e.n]); (pool[k].ns || [e.n]).forEach(function (x) { if (ns0.indexOf(x) < 0) ns0.push(x); }); }
        delete pool[k];
      } else kept.push(k);
    });
  });
  // 두 공시(소유보고 하나와 대량보유·최대주주변동 하나)가 같은 수량·이틀 안의 거래를 두 건 넘게 똑같이 적었으면, 이름이 달라도(이름 칸을 잘못 읽었거나 회사 이름이 바뀜:
  // DS단석 한수현/한지희, 한국선재 MH머트리얼즈/만호제강) 같은 거래들로 보고 소유보고 쪽을 남깁니다. 본인이 낸 소유보고의 이름이 맞는 이름입니다.
  [buys, sells].forEach(function (pool) {
    var ks = Object.keys(pool), pair = {};
    ks.forEach(function (k) {
      var e = pool[k].e; if (e.src !== '소유보고') return;
      ks.forEach(function (j) {
        var f = pool[j].e; if (j === k || f.src === '소유보고' || f.n === e.n || nameNear_(f.w, e.w)) return;
        if (pool[j].c * f.q !== pool[k].c * e.q || Math.abs(dayNum_(f.d) - dayNum_(e.d)) > 2) return;
        var pk = e.n + '|' + f.n; (pair[pk] = pair[pk] || []).push([k, j]);
      });
    });
    Object.keys(pair).forEach(function (pk) {
      var m = pair[pk]; if (m.length < 2) return;
      m.forEach(function (kj) { if (pool[kj[0]] && pool[kj[1]]) { if (!pool[kj[0]].e.p && pool[kj[1]].e.p) pool[kj[0]].e.p = pool[kj[1]].e.p; delete pool[kj[1]]; } });
    });
  });
  // 한 공시에 합계 한 줄로 적힌 거래(최대주주변동 "삼익HDS 매도 80.4만주")를 다른 공시가 여러 줄로 나눠 적었으면(대량보유 48만+32만),
  // 같은 사람·같은 방향·14일 안의(계약일·결제일 차이: 드림인사이트 11/20 ↔ 12/01·12/02) 다른 공시 줄 수량 합이 그 한 줄과 같으면(2% 이내) 같은 거래로 보고, 단가 없는 쪽을 지웁니다(삼익THK 26.11.12).
  [buys, sells].forEach(function (pool) {
    var ks = Object.keys(pool);
    ks.forEach(function (k) {
      var b = pool[k], e = b && b.e; if (!e) return;
      var me = personKey_(e.w), q = b.c * e.q;
      var others = ks.filter(function (j) { var f = pool[j] && pool[j].e; return f && j !== k && f.n !== e.n && personKey_(f.w) === me && Math.abs(dayNum_(f.d) - dayNum_(e.d)) <= 14; });
      if (others.length < 2) return; // 1:1은 위에서 이미 처리
      var sum = others.reduce(function (s, j) { return s + pool[j].c * pool[j].e.q; }, 0);
      if (Math.abs(sum - q) > q * 0.02) return;
      var priced = others.every(function (j) { return pool[j].e.p; });
      if (e.p && !priced) { // 합계 줄에만 단가가 있으면 합계 줄을 남기고 나눠 적힌 줄을 지웁니다
        others.forEach(function (j) { if (withSell) { var ns1 = b.ns || (b.ns = [e.n]); (pool[j].ns || [pool[j].e.n]).forEach(function (x) { if (ns1.indexOf(x) < 0) ns1.push(x); }); } delete pool[j]; });
        return;
      }
      var keep = pool[others[0]];
      if (withSell) { var ns0 = keep.ns || (keep.ns = [keep.e.n]); (b.ns || [e.n]).forEach(function (x) { if (ns0.indexOf(x) < 0) ns0.push(x); }); }
      delete pool[k];
    });
  });
  // 최대주주변동처럼 이름 없이 적힌 줄은, 다른 공시에 같은 수량·가까운 날짜로 이름이 적힌 거래가 있으면 그 거래의 반복으로 봅니다.
  [buys, sells].forEach(function (pool) {
    var ks = Object.keys(pool);
    ks.forEach(function (k) {
      var e = pool[k] && pool[k].e; if (!e || !/이름 확인 필요/.test(e.w || '')) return;
      var twin = ks.some(function (j) { var f = pool[j] && pool[j].e; return f && j !== k && !/이름 확인 필요/.test(f.w || '') && f.q === e.q && f.n !== e.n && Math.abs(dayNum_(f.d) - dayNum_(e.d)) <= 7; });
      if (twin) delete pool[k];
    });
  });
  // 같은 증여가 공시마다 날짜가 며칠 다르게(증여일·주권 교부일 등) 적히면 같은 수량·7일 안·준 사람과 받은 사람이 어긋나지 않을 때 한 번만(SNT홀딩스 12/30).
  (function () {
    var ks = Object.keys(gifts), same = function (a, b) { return !a || !b || personKey_(a) === personKey_(b); };
    ks.sort(function (a, b) { var x = gifts[a].e, y = gifts[b].e; return (y.p ? 1 : 0) - (x.p ? 1 : 0) || (x.d < y.d ? -1 : 1); });
    var kept = [];
    ks.forEach(function (k) {
      var g = gifts[k], e = g.e;
      // 수량은 합계로 비교합니다(한 공시는 79.97만주 두 줄, 다른 공시는 159.94만주 한 줄: 삼천당제약 윤대인)
      var tot = function (x) { return Math.max(x.ci, x.co) * x.e.q; };
      var j = kept.filter(function (j) { var h = gifts[j], f = h.e; return f.n !== e.n && tot(h) === tot(g) && (f.d !== e.d || f.q !== e.q) && Math.abs(dayNum_(f.d) - dayNum_(e.d)) <= 7 && same(h.give, g.give) && same(h.take, g.take); })[0];
      if (j) {
        var h = gifts[j]; if (h.e.q === e.q) { h.ci = Math.max(h.ci, g.ci); h.co = Math.max(h.co, g.co); } if (!h.give) h.give = g.give; if (!h.take) h.take = g.take; if (!h.e.p && e.p) h.e.p = e.p;
        delete gifts[k];
      } else kept.push(k);
    });
  })();
  // 증여 합계 한 줄(최대주주변동 "최평규 증여 182.7만주")과 나눠 적힌 줄(대량보유 82.4만·100.3만주)이 다른 공시에 같이 있으면 합계 줄을 뺍니다(SNT홀딩스 12/30).
  (function () {
    var same = function (a, b) { return !a || !b || personKey_(a) === personKey_(b); };
    Object.keys(gifts).forEach(function (k) {
      var g = gifts[k]; if (!g || !g.co) return;
      var o = Object.keys(gifts).filter(function (j) { var h = gifts[j]; return j !== k && h && h.co && h.e.n !== g.e.n && same(h.give, g.give) && Math.abs(dayNum_(h.e.d) - dayNum_(g.e.d)) <= 14; });
      if (o.length < 2) return;
      var sum = o.reduce(function (x, j) { return x + gifts[j].co * gifts[j].e.q; }, 0);
      if (Math.abs(sum - g.co * g.e.q) <= g.e.q * 0.02) delete gifts[k];
    });
  })();
  // 증여: 같은 날 주는 쪽(-) 줄이 있으면, 받는 쪽(+)만 있는 줄은 같은 증여의 다른 쪽이라 금액에서 뺍니다.
  var goDay = {};
  Object.keys(gifts).forEach(function (k) { if (gifts[k].co) goDay[gifts[k].e.d] = (goDay[gifts[k].e.d] || []).concat(k); });
  Object.keys(gifts).forEach(function (k) {
    var g = gifts[k]; if (g.co || !goDay[g.e.d]) return;
    var gs = goDay[g.e.d].map(function (j) { return gifts[j]; }).filter(function (x) { return !x.take; });
    if (gs.length === 1 && g.take) gs[0].take = g.take;
    delete gifts[k];
  });
  // 사용자가 중복 확인 화면에서 '같은 거래'로 고른 짝은 한 번만 셉니다(소유보고 쪽, 없으면 단가 있는 쪽을 남김).
  Object.keys(DUP || {}).forEach(function (key) {
    var u = DUP[key]; if (!u || u.v !== 'same' || !u.a || !u.b) return;
    var hit = function (e, x, n) { return (e.n === x.n || (n && n.indexOf(x.n) >= 0)) && e.d === x.d; };
    if (u.c === 'G') {
      var gk = function (x) { return Object.keys(gifts).filter(function (k) { var g = gifts[k]; return g && hit(g.e, x) && Math.max(g.ci, g.co) * g.e.q === x.q; })[0]; };
      var g1 = gk(u.a), g2 = gk(u.b); if (g1 && g2 && g1 !== g2) { var dg = gifts[g2].e.src === '소유보고' ? g1 : g2; delete gifts[dg]; }
      return;
    }
    var pool = u.c === 'S' ? sells : buys;
    var fk = function (x) { return Object.keys(pool).filter(function (k) { var b = pool[k]; return b && hit(b.e, x, b.ns) && b.c * b.e.q === x.q; })[0]; };
    var k1 = fk(u.a), k2 = fk(u.b); if (!k1 || !k2 || k1 === k2) return;
    var e1 = pool[k1].e, e2 = pool[k2].e;
    var keep = e1.src === '소유보고' ? k1 : e2.src === '소유보고' ? k2 : (e1.p || !e2.p ? k1 : k2), drop = keep === k1 ? k2 : k1;
    if (!pool[keep].e.p && pool[drop].e.p) pool[keep].e.p = pool[drop].e.p;
    if (withSell) { var ns0 = pool[keep].ns || (pool[keep].ns = [pool[keep].e.n]); (pool[drop].ns || [pool[drop].e.n]).forEach(function (x) { if (ns0.indexOf(x) < 0) ns0.push(x); }); }
    delete pool[drop];
  });
  var list = [], buy = 0, gift = 0, sell = 0, est = false;
  [[buys, 'B'], [sells, 'S']].forEach(function (pc) {
    Object.keys(pc[0]).forEach(function (k) {
      var b = pc[0][k], e = b.e, p = e.p || prefAt_(price, e) || (typeof price === 'function' ? price(e.rd) : price);
      // 단가 점검: 그날 실제 종가와 60배 넘게 다르면(액면분할 정도의 차이는 남김) 잘못 읽은 단가로 보고 종가로 추정합니다(한국토지신탁 @45,317,974 사례).
      if (e.p && typeof price === 'function' && price.strict) { var cl = price.strict(e.d || e.rd); if (cl && (e.p > cl * 60 || e.p * 60 < cl || (e.p === e.q && (e.p > cl * 3 || e.p * 3 < cl)))) { PXBAD_.push({ n: e.n, d: e.d, w: e.w, p: e.p, close: cl }); e = Object.assign({}, e, { p: null, pbad: e.p }); p = cl; } }
      if (!e.p) est = true;
      var amt = p ? b.c * e.q * p : null;
      if (pc[1] === 'B') buy += amt || 0; else sell += amt || 0;
      var row = { d: e.d, w: e.w, c: pc[1], q: b.c * e.q, p: e.p, amt: amt, est: !e.p, src: e.src, n: e.n };
      if (e.pbad) row.pbad = e.pbad;
      if (b.ns) row.ns = b.ns;
      list.push(row);
    });
  });
  Object.keys(gifts).forEach(function (k) {
    var g = gifts[k], e = g.e, n = Math.max(g.ci, g.co), p = e.p || prefAt_(price, e) || (typeof price === 'function' ? price(e.rd) : price);
    est = true;
    var amt = p ? n * e.q * p : null;
    gift += amt || 0;
    var w = g.give && g.take ? g.give + ' → ' + g.take : (g.give ? g.give + ' (줌)' : g.take + ' (받음)');
    var gr = { d: e.d, w: w, c: 'G', q: n * e.q, p: e.p, amt: amt, est: !e.p, src: e.src, n: e.n };
    if (n > 1) { gr.u = e.q; gr.x = n; } // 같은 날 같은 수량 여러 번(예: 1만주×2)
    list.push(gr);
  });
  // 같은 기관의 같은 보유비율 보고(정정 공시 등)는 가장 늦은 것 한 번만
  var rk = {};
  ratios.sort(function (a, b) { return a.d < b.d ? 1 : -1; });
  ratios = ratios.filter(function (e) { var k = personKey_(e.w) + '|' + e.b + '|' + e.a + '|' + (e.dq || ''); if (rk[k]) return false; rk[k] = 1; return true; });
  list = list.concat(ratios);
  list.sort(function (a, b) { return a.d < b.d ? 1 : a.d > b.d ? -1 : 0; });
  return { list: list, buy: buy, gift: gift, sell: sell, est: est, done: done, all: rows.filter(function (r) { return r.k !== 'plan'; }).length };
}

/** 매일 점검: events_ 결과에 아직 남은 '같은 거래 두 번' 의심 짝(수량 같고 7일 안, 다른 공시). 업데이트 로그 [중복 의심]에 찍습니다. */
function dupSuspects_(list) {
  var out = [], rows = (list || []).filter(function (e) { return (e.c === 'B' || e.c === 'S' || e.c === 'G') && e.q; });
  for (var i = 0; i < rows.length; i++) for (var j = i + 1; j < rows.length; j++) {
    var a = rows[i], b = rows[j];
    if (a.c !== b.c || a.n === b.n || Math.abs(a.q) !== Math.abs(b.q) || Math.abs(dayNum_(a.d) - dayNum_(b.d)) > 7) continue;
    if (DUP && DUP[dupKey_(a, b)]) continue; // 사용자가 이미 고른 짝
    if (a.c !== 'G' && a.p && b.p && Math.abs(a.p - b.p) > a.p * 0.01) continue; // 단가가 다르면 다른 거래
    if (a.c !== 'G' && !nameNear_(a.w, b.w) && !(Math.abs(a.q) >= 10000 && a.p && b.p)) continue;
    if (!nameNear_(a.w, b.w) && a.src === '소유보고' && b.src === '소유보고') continue; // 다른 임원이 각자 낸 소유보고는 각자의 거래(동양 임원 20,000주씩) // 다른 사람이 같은 수량을 산 것은 보통 별개(큰 덩어리·같은 단가만 의심)
    out.push([a, b]);
  }
  return out;
}

/** 그날(없으면 그 전 마지막 거래일) 종가. px = [[날짜, 종가], ...] 오름차순 */
function closeOn_(px, ymd) {
  if (!px || !px.length || !ymd) return null;
  var lo = 0, hi = px.length - 1, ans = null;
  while (lo <= hi) { var mid = (lo + hi) >> 1; if (px[mid][0] <= ymd) { ans = px[mid][1]; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}
/** 단가가 없는 거래의 추정가: 공시일 종가 → 없으면 주어진 값 */
function priceFn_(px, fallback, code) { var f = function (d) { return closeOn_(px, d) || fallback; }; f.strict = function (d) { return closeOn_(px, d); }; f.pref = function (k, d) { return prefClose_(code, k, d); }; return f; }
/* 우선주: 공시의 주식 종류가 상장된 우선주(예: 아모레퍼시픽홀딩스 3우선주(전환) → 3우C)면 그 우선주 종가로 금액을 셉니다. */
// 우선주 줄: "우선주"·"3우선주(전환)"·"종류주식"·"의결권있는 주식으로 전환될주식" 등(보통주 제외)
var PREF_RE = /(우선|종류주식|전환될|전환주식)/, PREFC_ = {}, PREFPX_ = {};
function prefSpec_(k) { k = String(k || ''); return !PREF_RE.test(k) ? 0 : /\d\s*(?:종|우)/.test(k) ? 3 : /전환/.test(k) ? 2 : 1; } // 주식 종류 글이 얼마나 구체적인지
function prefAt_(price, e) {
  if (!e || !e.kp || !price || typeof price.pref !== 'function') return null;
  var b = typeof price.best === 'function' ? price.best(e.d || e.rd, e.q) : null, k = prefSpec_(b) > prefSpec_(e.kp) ? b : e.kp; // 같은 날 다른 공시에 더 자세한 종류가 있으면 그것으로
  var v = price.pref(k, e.d || e.rd); if (v) e.pref = 1; return v || null;
}
function prefPick_(kindTxt, cands) {
  // cands: [[코드, 이름], ...] (보통주 제외). "3우선주" → 이름에 "3우", 숫자 없으면 숫자 없는 "…우"
  var m = String(kindTxt || '').match(/(\d)\s*(?:종|우)/), dg = m ? m[1] : (/제\s*(\d)/.test(kindTxt) ? RegExp.$1 : '');
  if (dg) { var h1 = cands.filter(function (c) { return new RegExp(dg + '우').test(c[1]); }); if (h1.length === 1) return h1[0][0]; }
  // "전환"이 들어간 종류(전환우선주·전환될주식)는 이름 끝이 B·C 같은 신형 우선주
  if (/전환/.test(kindTxt)) { var h2 = cands.filter(function (c) { return /우[A-Z]$/.test(c[1]); }); if (h2.length === 1) return h2[0][0]; }
  var h3 = cands.filter(function (c) { return /우$/.test(c[1]) && !/\d우/.test(c[1]); });
  if (h3.length === 1 && !dg) return h3[0][0];
  return cands.length === 1 ? cands[0][0] : null;
}
function prefCode_(code) {
  if (!code || !/^\d{6}$/.test(code)) return [];
  if (PREFC_[code]) return PREFC_[code];
  var cache = CacheService.getScriptCache(), ck = 'prf2:' + code, hit = cache.get(ck);
  if (hit) { try { return (PREFC_[code] = JSON.parse(hit)); } catch (e) {} }
  var base = code.slice(0, 5), cs = ['5', '7', '9', 'K', 'L', 'M', 'N'].map(function (x) { return base + x; }).filter(function (c) { return c !== code; });
  var out = [];
  try {
    var rs = UrlFetchApp.fetchAll(cs.map(function (c) { return { url: 'https://m.stock.naver.com/api/stock/' + c + '/basic', muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://m.stock.naver.com/' } }; }));
    rs.forEach(function (r, i) { try { if (r.getResponseCode() !== 200) return; var j = JSON.parse(r.getContentText('UTF-8')); if (j && j.stockName && /우/.test(j.stockName)) out.push([cs[i], String(j.stockName)]); } catch (e) {} });
  } catch (e) {}
  try { cache.put(ck, JSON.stringify(out), 21600); } catch (e) {}
  return (PREFC_[code] = out);
}
function prefClose_(code, kindTxt, ymd) {
  if (!code || !PREF_RE.test(kindTxt || '')) return null;
  var pc = prefPick_(kindTxt, prefCode_(code)); if (!pc) return null;
  if (!PREFPX_[pc]) {
    var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd'), since = ymdShift_(today, -1200);
    try { PREFPX_[pc] = parsePrice_(UrlFetchApp.fetch(priceReq_(pc, since, today).url, { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0' } }).getContentText('UTF-8'), since, today); } catch (e) { PREFPX_[pc] = []; }
  }
  return closeOn_(PREFPX_[pc], String(ymd || '').replace(/[^\d]/g, '').slice(0, 8)) || null;
} // strict: 그날까지의 실제 종가만(상장 전이면 없음)

// 같은 사람으로 볼 이름: (주)·주식회사·띄어쓰기 무시하고 같거나, 세 글자 이상에서 한 글자만 다름(공시 오타: 성창기업지주 (주)선앤엘/(주)선앨엘)
// 영문 약자를 한글 읽기로(LS전선 = 엘에스전선(주), DB = (주)DB Inc.): 회사 이름 비교에만 씁니다.
var ABC_ = { a: '에이', b: '비', c: '씨', d: '디', e: '이', f: '에프', g: '지', h: '에이치', i: '아이', j: '제이', k: '케이', l: '엘', m: '엠', n: '엔', o: '오', p: '피', q: '큐', r: '알', s: '에스', t: '티', u: '유', v: '브이', w: '더블유', x: '엑스', y: '와이', z: '지' };
function nameKo_(s) { return personKey_(s).replace(/(inc|corp|co|ltd|limited|corporation|holdings?)\.?/g, '').replace(/&/g, '앤').replace(/[.,]/g, '').replace(/[a-z]/g, function (c) { return ABC_[c]; }); }
// 법인 형태 낱말(재단법인·유한회사 등)은 비교에서 뺍니다(재단법인 삼익문화재단 = 삼익문화재단, 킬링턴 유한회사 = 킬링턴).
function bareName_(s) { return personKey_(s).replace(/재단법인|사단법인|유한책임회사|유한회사|합자회사|합명회사|\(유한\)|\(유\)|\(재\)|\(사\)|\(합\)/g, ''); }
function nameNear_(a, b) {
  var x = personKey_(a), y = personKey_(b);
  if (x === y) return true;
  if (x && y && bareName_(a) && bareName_(a) === bareName_(b)) return true;
  // 영문과 한글을 같이 적은 이름("Lee Drew Sukhwan 이석환")은 한글 부분이 같으면 같은 사람
  var hx = x.replace(/[^가-힣]/g, ''), hy = y.replace(/[^가-힣]/g, '');
  if (/[a-z]/.test(x + y) && hx.length >= 2 && hx === hy) return true;
  if (x && y && /[a-z]/.test(x + y) && nameKo_(a) === nameKo_(b)) return true;
  // 조합·펀드·회사 이름이 줄여 적힌 경우(인터베스트 ↔ 인터베스트딥테크투자조합, …사모투자 ↔ …사모투자합자회사): 네 글자 이상이 다른 이름의 앞부분이면 같은 곳
  if (x && y && Math.min(x.length, y.length) >= 4 && (x.indexOf(y) === 0 || y.indexOf(x) === 0) && /조합|펀드|투자|회사|주식회사|\(주\)|㈜|홀딩스|유한/.test(a + b)) return true;
  // 공시 제출인 이름은 줄여 쓰는 일이 많습니다(에스넷 = 에스넷시스템(주), 에스엠 = (주)에스엠엔터테인먼트, KX = ㈜케이엑스이노베이션).
  // 한쪽이 회사 표시((주)·㈜·주식회사)가 있는 이름이고, 다른 쪽(두 글자 이상)이 그 이름의 앞부분이면 같은 회사로 봅니다.
  var ka = nameKo_(a), kb = nameKo_(b), sh = ka.length <= kb.length ? ka : kb, lg = sh === ka ? kb : ka;
  if (sh.length >= 2 && lg.indexOf(sh) === 0 && /주식회사|\(주\)|㈜/.test(a + b)) return true;
  // 사람 이름(세 글자: 이학영/이학주)은 한 글자 차이도 다른 사람일 수 있어, 회사·조합 이름이거나 다섯 글자 이상일 때만 오타로 봅니다.
  var corp = /주식회사|\(주\)|㈜|조합|펀드|유한/;
  if (!x || !y || /이름확인필요/.test(x + y) || x.length !== y.length || x.length < 3 || (x.length < 5 && !(corp.test(a) && corp.test(b)))) return false;
  var d = 0; for (var i = 0; i < x.length; i++) if (x[i] !== y[i] && ++d > 1) return false;
  return true;
}
function personKey_(s) {
  return String(s || '').replace(/\s+/g, '').replace(/주식회사|\(주\)|㈜/g, '').toLowerCase();
}

/** 상세 버튼: 그 회사의 1년 매수·증여 일정. 자동 갱신 때 미리 만들어 둔 것을 바로 돌려줍니다. */
function getSchedule(cc, ymd) {
  ymd = cleanYmd_(ymd);
  cc = String(cc || '').replace(/[^\d]/g, '');
  var key = 'sc2:' + cc + ':' + ymd;
  var hit = cacheGet_(key);
  if (hit) return hit;
  var st = store_('sched');
  var v = st.get(key);
  if (v) { cachePut_(key, v); return v; }
  var out = buildSchedule_(cc, null, ymd, store_('corp'), store_('docs'), null, true);
  if (!out.pending) { st.set(key, out); st.flush(); cachePut_(key, out); }
  return out;
}

function buildSchedule_(cc, sc, ymd, corp, docs, targets, allowFetch) {
  var since = ymdShift_(ymd, -CFG.SCHED_DAYS);
  var info = corp.get('c:' + cc) || {};
  sc = sc || info.s;
  var rows = yearRows_(cc, ymd, since, corp, targets);
  if (!rows) return { pending: true, corp: info.n || '' };
  var m = corp.get('m:' + sc + ':' + ymd) || {};
  var px0 = sc ? corp.get('px2:' + sc + ':' + ymd) : null;
  var ev = events_(rows, docs, priceFn_(px0, m.price || null, sc), true, true);
  var months = {};
  ev.list.forEach(function (e) {
    var k = (e.d || '').slice(0, 6);
    if (!k || e.c === 'R') return;
    var o = months[k] || (months[k] = { m: k, buy: 0, gift: 0, sell: 0 });
    if (e.c === 'B') o.buy += e.amt || 0; else if (e.c === 'S') o.sell += e.amt || 0; else o.gift += e.amt || 0;
  });
  var ml = [];
  for (var i = 23; i >= 0; i--) {
    var dd = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1 - i, 1));
    var key = dd.getUTCFullYear() + pad2_(dd.getUTCMonth() + 1);
    ml.push(months[key] || { m: key, buy: 0, gift: 0 });
  }
  // 자사주 취득결정·신탁계약 (노란색)
  var trs = (corp.get('t2:' + cc + ':' + ymd) || []).map(function (r) {
    var d = docs.get('d:' + r.n) || {};
    return { d: String(r.d || '').replace(/[^\d]/g, ''), c: 'T', w: r.nm.indexOf('신탁') >= 0 ? '자사주 신탁계약' : '자사주 취득결정', amt: d.amt || null, n: r.n, src: '주요사항보고' };
  }).filter(function (e) { return e.d >= since; });
  var trM = {}, trC = {};
  trs.forEach(function (e) { var k = e.d.slice(0, 6); trM[k] = (trM[k] || 0) + (e.amt || 0); trC[k] = (trC[k] || 0) + 1; });
  ml = ml.map(function (o) { o = { m: o.m, buy: o.buy, gift: o.gift, sell: o.sell || 0 }; if (trC[o.m]) { o.tr = trM[o.m]; o.trn = trC[o.m]; } return o; });
  // 아직 끝나지 않은 거래계획
  var plans = [];
  rows.forEach(function (r) {
    if (r.k !== 'plan') return;
    var d = docs.get('d:' + r.n);
    if (!d || d.err) return;
    var ends = String(d.per || '').match(/(\d{4})\D{1,3}(\d{1,2})\D{1,3}(\d{1,2})\D*$/);
    var end = ends ? ends[1] + pad2_(ends[2]) + pad2_(ends[3]) : '';
    if (end && end < ymd) return;
    var pp = closeOn_(px0, r.d) || m.price;
    plans.push({ d: r.d, c: d.c, typ: d.typ || '', q: d.q || null, per: d.per || '', who: (d.who && d.who.length ? d.who : [r.f]).slice(0, 4), n: r.n, amt: d.amt || (d.q && pp ? d.q * pp : null), est: !d.amt });
  });
  var px = sc ? corp.get('px2:' + sc + ':' + ymd) : null;
  if (!px && sc && allowFetch) {
    try {
      px = parsePrice_(UrlFetchApp.fetch(priceReq_(sc, since, ymd).url, { muteHttpExceptions: true }).getContentText('UTF-8'), since, ymd);
      if (!px.length) px = fchartPrice_(sc, since, ymd);
      if (px.length) { corp.set('px2:' + sc + ':' + ymd, px); corp.flush(); }
    } catch (e) { px = []; }
  }
  var trAmt = 0; trs.forEach(function (e) { trAmt += e.amt || 0; });
  var evs = ev.list.concat(trs).sort(function (a, b) { return a.d < b.d ? 1 : a.d > b.d ? -1 : 0; });
  return { corp: info.n || '', since: since, ymd: ymd, events: evs, months: ml, prices: px || [], buy: ev.buy, gift: ev.gift, sell: ev.sell, tr: trAmt, trN: trs.length, plans: plans, done: ev.done, all: ev.all, cap: m.cap || null, capAt: m.at || '' };
}

function cacheGet_(k) {
  try { var v = CacheService.getScriptCache().get(k); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
function cachePut_(k, o) {
  try { CacheService.getScriptCache().put(k, JSON.stringify(o), 21600); } catch (e) {}
}

/* ===================== DART ===================== */

function dartReq_(path, params) {
  var q = ['crtfc_key=' + getKey_()];
  Object.keys(params).forEach(function (k) { q.push(k + '=' + encodeURIComponent(params[k])); });
  return { url: DART + path + '?' + q.join('&'), muteHttpExceptions: true };
}

function dartJson_(path, params) {
  // OpenDART가 가끔 빈 응답을 줍니다(12/31 업데이트가 멈춘 원인). 세 번까지 다시 받고, 그래도 안 되면 알 수 있는 오류로 끝냅니다.
  var j = null, txt = '';
  for (var t = 0; t < 3 && !j; t++) {
    if (t) Utilities.sleep(1500 * t);
    txt = UrlFetchApp.fetch(dartReq_(path, params).url, { muteHttpExceptions: true }).getContentText('UTF-8');
    try { j = JSON.parse(txt); } catch (e) { j = null; }
  }
  if (!j) throw new Error('OpenDART 응답을 읽지 못했어요(빈 응답 ' + String(txt || '').length + '자): ' + path);
  if (j.status === '000' || j.status === '013') return j;
  throw new Error('OpenDART 오류 ' + j.status + ': ' + j.message);
}

/** 그날의 지분공시(D) 전체와 거래소공시(I) 중 최대주주등소유주식변동신고서 */
function listDay_(ymd) {
  // 그날 이미 본 접수번호는 기억해 두고, 전체 건수가 늘었을 때만 새 것을 찾을 때까지 넘겨 봅니다.
  var st = store_('corp');
  var key = 'L:' + ymd;
  var c = st.get(key) || { D: { n: 0, seen: [] }, I: { n: 0, seen: [] }, keep: [] };
  if (c.cv !== 2) { c.D = { n: 0, seen: [] }; c.I = { n: 0, seen: [] }; c.cv = 2; } // 최대주주변경 공시를 모으기 시작하면서 그날 목록을 한 번 다시 훑기
  ['D', 'I'].forEach(function (ty) {
    var s = c[ty], seen = {};
    s.seen.forEach(function (n) { seen[n] = 1; });
    var page = 1, found = 0;
    while (true) {
      var j = dartJson_('list.json', { bgn_de: ymd, end_de: ymd, pblntf_ty: ty, page_no: page, page_count: 100 });
      if (j.status === '013') break;
      var total = Number(j.total_count || 0);
      if (page === 1 && total === s.n) break;
      (j.list || []).forEach(function (x) {
        if (seen[x.rcept_no]) return;
        seen[x.rcept_no] = 1; s.seen.push(x.rcept_no); found++;
        if (x.stock_code && kindOf_(x.report_nm) && (ty === 'D' || kindOf_(x.report_nm) === 'mx' || kindOf_(x.report_nm) === 'chg') && !c.keep.some(function (o) { return o.rcept_no === x.rcept_no; }))
          c.keep.push({ corp_code: x.corp_code, corp_name: x.corp_name, stock_code: x.stock_code, corp_cls: x.corp_cls, report_nm: x.report_nm, rcept_no: x.rcept_no, flr_nm: x.flr_nm, rcept_dt: x.rcept_dt });
      });
      if (s.seen.length >= total || page >= Number(j.total_page || 1)) { s.n = total; break; }
      page++;
    }
  });
  st.set(key, c);
  return c.keep;
}

function fetchDocs_(rcepts, again) {
  var out = {};
  var rs = UrlFetchApp.fetchAll(rcepts.map(function (rc) { return dartReq_('document.xml', { rcept_no: rc }); }));
  rs.forEach(function (r, i) {
    var rc = rcepts[i];
    out[rc] = null;
    try {
      var blob = r.getBlob();
      blob.setContentType('application/zip');
      var files = Utilities.unzip(blob);
      var main = files.filter(function (f) { return f.getName() === rc + '.xml'; })[0] ||
        files.filter(function (f) { return /\.xml$/i.test(f.getName()); })[0];
      if (!main) return;
      var s = main.getDataAsString('UTF-8');
      if (s.indexOf('\uFFFD') >= 0) s = main.getDataAsString('EUC-KR');
      out[rc] = s;
    } catch (e) {
      // 압축 파일이 아니면 오류 응답(한도 초과 등)
      var txt = '';
      try { txt = r.getContentText('UTF-8'); } catch (e2) {}
      if (/<status>020<\/status>|"status":"020"/.test(txt)) throw new Error('OpenDART 하루 요청 한도를 넘었어요.');
    }
  });
  // 원문을 못 받은 것(빈 응답 등: 피노·바이오비쥬 12/28 "원문을 못 읽었어요")은 잠시 뒤 한 번 더 받아 봅니다.
  var miss = rcepts.filter(function (rc) { return out[rc] == null; });
  if (miss.length && !again) {
    try { Utilities.sleep(2000); } catch (e) {}
    var o2 = fetchDocs_(miss, true);
    miss.forEach(function (rc) { if (o2[rc] != null) out[rc] = o2[rc]; });
  }
  return out;
}


/* ===================== 원문 해석 ===================== */

/** 보는 공시 종류: own 소유상황보고서, plan 거래계획보고서, big 대량보유상황보고서, mx 최대주주등소유주식변동신고서 */
function kindOf_(reportNm) {
  var nm = norm_(reportNm);
  if (nm.indexOf('거래계획보고서') >= 0) return 'plan';
  if (nm.indexOf('특정증권등소유상황보고서') >= 0) return 'own';
  if (nm.indexOf('대량보유상황보고서') >= 0) return 'big';
  if (nm.indexOf('최대주주등소유주식변동신고서') >= 0) return 'mx';
  if (/^(\[.*?\])*최대주주변경$/.test(nm)) return 'chg'; // 제목이 "최대주주변경"인 공시만(양수도·담보 계약 공시는 빼요)
  return null;
}

/** 최대주주 변경 관련 거래소 공시: 변경 / 양수도(변경을 수반하는 주식양수도 계약) / 담보(담보제공 계약) / 담보해소 */
function chgKind_(reportNm) { return kindOf_(reportNm) === 'chg' ? '변경' : null; }
var PV_CHG = 4; // 3: 세부변경내역으로 증여·매수 줄 만들기, 4: 제3자배정 유상증자 등 장내매수가 아닌 변경은 기록 안 함
/** 최대주주 변경 사유 → 'G' 증여, 'B' 매수, null 기록 안 함.
 사용자 기준(12-29): 증여 아니면 매수. 단, 제3자배정 유상증자처럼 장내매수가 아닌 변경은 기록하지 않아요.
 장외 주식양수도(최대주주 지분을 사들인 것)는 매수로 둡니다. 사유를 알 수 없으면 기록하지 않아요. */
var CHG_NOTBUY_RE = /(유상증자|제3자\s*배정|신주|증자|전환|인수권|행사|합병|분할|상속|감자|담보권|담보\s*실행|반대매매|소각|현물\s*출자|출자|교환|공개\s*매수|경매|임의\s*처분|사망|의결권|공동\s*보유|특별관계|회생|출자전환)/;
function chgWhyKind_(why) {
  var w = String(why || '').replace(/\s+/g, ' ');
  if (/(증여|수증)/.test(w)) return 'G';
  if (CHG_NOTBUY_RE.test(w)) return null;
  if (/(매수|매입|취득|양수|양도|매각|매도)/.test(w)) return 'B';
  return null;
}

/** 최대주주 변경 공시 원문 읽기: 표의 "항목 | 값" 줄에서 필요한 값만 */
function parseChg_(reportNm, xml) {
  var T = tables_(xml), out = { t: 'chg', sub: chgKind_(reportNm) || '변경', l: [], v: PV_CHG, b: {}, a: {}, rows: [] };
  var lab = function (c) { return norm_(c).replace(/^[\-\d.\s()가-하]{0,4}[.)]\s*/, '').replace(/^-/, ''); };
  var st = null;
  // 정정 공시는 맨 앞에 정정 사항 표가 있어, 본문 표(변경내용·담보제공자·계약 당사자 등이 있는 표)를 찾습니다.
  var main = T.filter(function (rows) { return rows.some(function (r) { return r.some(function (c) { return /^(1\.)?\s*(변경내용|담보제공자\(최대주주\)관련사항|주식담보계약해소내역|계약당사자)/.test(norm_(c)); }); }); })[0] || T[0] || [];
  main.forEach(function (r) {
    var cells = r.map(function (c) { return String(c).trim(); }).filter(function (c) { return c !== ''; });
    if (cells.length < 2) return;
    var key = cells.slice(0, -1).map(lab).join(''), val = cells[cells.length - 1];
    if (/변경전/.test(key)) st = 'b'; else if (/변경후|변경예정최대주주/.test(key)) st = 'a';
    if (/공시일현재/.test(key)) st = 'now'; else if (/담보권전부실행시/.test(key)) st = 'exec';
    // 한 줄에 "항목 | 값"이 여러 쌍인 경우(양도인·양수인)
    for (var i = 0; i + 1 < cells.length; i++) {
      var k1 = lab(cells[i]);
      if (k1 === '양도인' && !out.seller) out.seller = cells[i + 1];
      if (k1 === '양수인' && !out.buyer) out.buyer = cells[i + 1];
      if (k1 === '담보제공자' && !out.owner) out.owner = cells[i + 1];
    }
    if (/최대주주(등)?$/.test(key) && (st === 'b' || st === 'a')) out[st].w = val;
    else if (/^변경예정최대주주$/.test(key)) out.a.w = val;
    else if (/소유주식수|예정소유주식수/.test(key)) { var tg = /예정/.test(key) ? 'a' : st; if (tg) (out[tg] = out[tg] || {}).q = num_(val); }
    else if (/소유비율|지분율|예정소유비율/.test(key)) { var tg2 = /예정/.test(key) ? 'a' : st; if (tg2) (out[tg2] = out[tg2] || {}).r = parseFloat(String(val).replace(/[^\d.\-]/g, '')); }
    else if (/^변경사유$|^해소사유$/.test(key)) out.why = val.slice(0, 300);
    else if (/^(변경일자|변경예정일자|담보계약해소일)$/.test(key)) out.date = val;
    else if (/^계약일자$|담보권설정계약체결일/.test(key)) out.cdate = val;
    else if (/양수도주식수/.test(key)) out.dq = num_(val);
    else if (/1주당가액/.test(key)) out.dp = num_(val);
    else if (/양수도대금/.test(key)) out.damt = num_(val);
    else if (/채무\(차입\)금액총액/.test(key)) out.loan = num_(val);
    else if (/담보설정금액총액/.test(key) && !out.pamt) out.pamt = num_(val);
    else if (/누적담보제공주식총수/.test(key)) out.pq = num_(val);
    else if (/해소된담보제공주식수/.test(key)) out.relq = num_(val);
    else if (/명칭\(성명/.test(key) && !out.owner) out.owner = val;
    else if (/^지분인수목적$/.test(key) && val !== '-') out.purpose = val.slice(0, 200);
    else if (/차입금\(원\)$/.test(key) && num_(val)) out.borrow = num_(val);
  });
  // 세부변경내역: 성명 | 관계 | 변경전 주식수 | 지분율 | 변경후 주식수 | 지분율
  T.forEach(function (rows) {
    if (rows === main || out.rows.length || !rows.some(function (r) { return r.some(function (c) { return /^관계$/.test(norm_(c)); }); })) return;
    rows.forEach(function (r) {
      if (r.length < 6 || !/[가-힣A-Za-z]/.test(r[0]) || /성명/.test(r[0])) return;
      var n = function (x) { return /^\s*-\s*$/.test(x) ? 0 : num_(x); };
      out.rows.push({ w: r[0].trim().slice(0, 30), rel: r[1].trim().slice(0, 30), bq: n(r[2]), br: parseFloat(r[3]) || 0, aq: n(r[4]), ar: parseFloat(r[5]) || 0 });
    });
    out.rows = out.rows.slice(0, 12);
  });
  // 사람별 주식 수 변화 → 내부자 공시와 같은 줄. 사유에 증여·수증이 있으면 증여, 아니면 매수(줄면 매도)로 봅니다.
  var wk = chgWhyKind_(out.why), gift = wk === 'G', dm = String(out.date || '').match(/(\d{4})\D?(\d{1,2})\D?(\d{1,2})/);
  if (!wk) out.skip = 1; // 장내매수·증여가 아닌 변경(제3자배정 유상증자 등): 줄을 만들지 않아 카드에 안 나와요.
  var dt = dm ? dm[1] + pad2_(dm[2]) + pad2_(dm[3]) : '';
  out.rows.forEach(function (r) {
    var q = (r.aq || 0) - (r.bq || 0);
    if (!q || !wk) return;
    var c = gift ? (q > 0 ? 'GI' : 'GO') : (q > 0 ? 'B' : 'S');
    var lbl = gift ? (q > 0 ? '수증(+)' : '증여(-)') : (q > 0 ? '최대주주변경 취득(+)' : '최대주주변경 처분(-)');
    out.l.push({ c: c, r: lbl, d: dt, w: r.w, k: '', b: r.bq || 0, q: q, a: r.aq || 0, p: null });
  });
  out.n = out.l.length; out.s = 1;
  out.chk = { kind: 'chg', ok: null, why: '' };
  return out;
}

function parseDoc_(reportNm, xml) {
  if (chgKind_(reportNm)) return parseChg_(reportNm, xml);
  var k = kindOf_(reportNm) || 'own';
  var out = k === 'plan' ? parsePlan_(tables_(xml), xml) : parseOwn_(tables_(xml), k);
  out.v = docVer_(k);
  out.pp = 6; // 6: 같은 사람 매수·매도 같은 수량이면 둘 다 뺌 · 5: 검증에서 주식 아닌 증권 줄 빼기 · 4: 검증에서 방법 '-' 줄에 윗줄 사유를 잇지 않음 · 1: 단가 칸 두 줄을 따로 읽는 해석 · 2: '취득 1,023'·소수점 단가 · 3: 검증의 다른 방식도 시간외매매(+/-)를 매수·매도로
  try { out.chk = verifyDoc_(k, xml, out); } catch (e) { out.chk = { err: String(e && e.message || e).slice(0, 80) }; }
  return out;
}

/* ===================== 두 번째 해석기(검증용) =====================
 본 해석기(parseOwn_·parsePlan_)와 다른 방식으로 같은 원문을 다시 읽어 수량을 대조합니다.
 - 소유상황·대량보유·최대주주 변동: 표의 칸 위치 대신 "변동 전 + 증감 = 변동 후"가 맞는 세 숫자를 줄마다 찾고,
   그 줄의 사유 글자로 매수·매도·증여·수증을 나눠 더합니다.
 - 거래계획: "(2) 거래수량" 제목 바로 뒤 표(거래개시일이 있는 표)에서 거래방법·수량을 읽습니다. */
// 검증 화면용: 그날 공시마다 두 해석기의 수량과 앱이 카드에 넣은 값을 나란히 담습니다.
function verifyList_(targets, docs, items) {
  var byR = {};
  (items || []).forEach(function (it) { byR[it.rcept] = it; });
  return targets.map(function (x) {
    var d = docs.get('d:' + x.rcept_no) || {}, ch = d.chk || null, it = byR[x.rcept_no];
    var o = { n: x.rcept_no, corp: x.corp_name, code: x.stock_code, flr: x.flr_nm, k: kindOf_(x.report_nm) || '', ok: ch ? ch.ok : null, why: ch && ch.why || '' };
    if (d.err) o.err = 1;
    if (ch && ch.kind === 'plan') o.src = { q: ch.q, c: ch.c, m: (ch.methods || []).join('·') };
    else if (ch && ch.src) { o.src = ch.src; o.app = ch.app; }
    if (d.t === 'plan') o.plan = { c: d.c, typ: d.typ || '', q: d.q || null, per: d.per || '', who: (d.who || []).slice(0, 2) };
    if (it) o.card = { buy: it.buy || 0, gift: it.gift || 0, amount: it.amount || 0, inst: !!it.inst };
    if (FIX[x.rcept_no]) o.fix = FIX[x.rcept_no];
    return o;
  }).filter(function (o) { return o.src || o.plan || o.card || o.err; });
}
function titledTables_(xml) {
  var out = [], tre = /<TABLE\b[\s\S]*?<\/TABLE>/gi, tm, last = 0;
  while ((tm = tre.exec(xml))) {
    var before = cellText_(xml.slice(last, tm.index)).replace(/\s+/g, ' ').trim();
    last = tm.index + tm[0].length;
    var rows = [], rre = /<TR\b[^>]*>([\s\S]*?)<\/TR>/gi, rm;
    while ((rm = rre.exec(tm[0]))) {
      var cells = [], cre = /<(TD|TH|TE|TU)\b[^>]*>([\s\S]*?)<\/\1>/gi, cm;
      while ((cm = cre.exec(rm[1]))) cells.push(cellText_(cm[2]));
      if (cells.length) rows.push(cells);
    }
    if (rows.length) out.push({ title: before.slice(-120), rows: rows });
  }
  return out;
}
function reasonKind_(r) {
  r = String(r || '').replace(/\s+/g, '');
  if (/수증/.test(r)) return 'GI';
  if (/증여/.test(r)) return /\(\+\)/.test(r) ? 'GI' : 'GO';
  if (/(매수|매입)/.test(r)) return NOTBUY_RE.test(r) ? 'X' : 'B';
  if (/(매도|처분)/.test(r) && !/(소각|반환|상환|담보|대여|합병|분할|교환|전환)/.test(r)) return 'S';
  // "시간외매매(+)"·"장외매매(-)"처럼 방향만 적힌 매매: 앱 해석(parse)과 같게 (+)는 매수, (-)는 매도(잉크테크 김형웅 60,000주)
  if (/매매/.test(r) && !/(신탁|위탁|계약)/.test(r) && !NOTBUY_RE.test(r)) return /\(\s*[\-－]\s*\)/.test(r) ? 'S' : /\(\s*\+\s*\)/.test(r) ? 'B' : 'X';
  return 'X';
}
function verifyDoc_(k, xml, parsed) {
  var T = titledTables_(xml);
  if (k === 'plan') {
    var o = { kind: 'plan', q: 0, c: '?', methods: [] };
    T.forEach(function (t) {
      var hd = (t.rows[0] || []).map(function (c) { return c.replace(/\s+/g, ''); });
      var titled = /\(2\)\s*거래\s*수량/.test(t.title) || hd.some(function (c) { return /거래개시일/.test(c); });
      if (!titled || o.q) return;
      t.rows.slice(1).forEach(function (row) {
        var meth = row.filter(function (c) { return /(매수|매도|증여|수증|취득|처분|장내|장외|상속)/.test(c); })[0];
        if (!meth) return;
        // 수량: 방법 칸 뒤에 나오는 첫 번째 큰 숫자(날짜·기간 일수 제외)
        var at = row.indexOf(meth), q = null;
        for (var i = at + 1; i < row.length && q == null; i++) { var n = num_(row[i]); if (n && !/\d{4}[.\-\/]/.test(row[i]) && Math.abs(n) >= 1) q = Math.abs(n); }
        if (!q) return;
        o.q += q; o.methods.push(meth.replace(/\s+/g, ''));
        var rk = reasonKind_(meth);
        o.c = rk === 'GI' || rk === 'GO' ? 'G' : rk === 'B' ? 'B' : rk === 'S' ? 'S' : o.c;
      });
    });
    var pq = parsed && parsed.q || 0;
    o.ok = !o.q ? null : (o.q === pq && (o.c === '?' || o.c === parsed.c));
    if (o.ok === false) o.why = '계획 수량·종류가 다름: 원문 ' + o.methods.join('·') + ' ' + o.q + '주, 앱 ' + (parsed.typ || parsed.c) + ' ' + pq + '주';
    return o;
  }
  var sum = { B: 0, S: 0, GO: 0, GI: 0, X: 0 }, rowsN = 0, bad = 0, seenRow = {}, per2 = {};
  T.forEach(function (t) {
    var lastR = null; // 사유 칸이 여러 줄에 걸쳐 합쳐진 경우(rowspan) 앞 줄의 사유를 이어 씁니다
    var maxLen = 0; t.rows.forEach(function (r) { if (r.length > maxLen) maxLen = r.length; });
    // 사람마다 표를 따로 두고 맨 위에 "성명 | 홍길동"으로 적는 신고서(최대주주등소유주식변동신고서)
    var tWho = '';
    t.rows.forEach(function (r) { for (var ci = 0; ci + 1 < r.length && !tWho; ci++) if (/^성\s*명$/.test(String(r[ci]).replace(/\s+/g, '')) && /[가-힣A-Za-z]/.test(r[ci + 1])) tWho = String(r[ci + 1]).trim(); });
    t.rows.forEach(function (row) {
      if (row.some(function (c) { return /합\s*계|소\s*계/.test(c); })) return; // 합계 줄은 세지 않음
      // 사유 칸: 끝이 (+)/(-)인 글자, 또는 사유 낱말. 머리칸(단가·비고·변동일·종류·방법 등)은 사유가 아님.
      var reason = row.filter(function (c) {
        var x = String(c).replace(/\s+/g, '');
        if (!x || x.length >= 40 || /\d{4}[.\-\/년]/.test(x) || /(단가|비고|변동일|종류|방법|사유|일자|\(원\)|\(주\))/.test(x)) return false;
        return /[가-힣]/.test(x) && (/\(\s*[+\-－]\s*\)$/.test(x) || /(매수|매도|매입|처분|증여|수증|취득|상속|행사|신규|소각|전환|배정|합병|분할|대여|상환|상여|기타)/.test(x));
      })[0];
      // 임원 선임·퇴임 줄(신규선임(유상취득)(+), 임원퇴임(-) 등)은 신분이 바뀌어 보고 대상에 들고 난 것이지 거래가 아닙니다.
      // 그 줄만 건너뛰고, 아래에 따로 적힌 장내매수 등은 그대로 셉니다.
      if (reason && /(선임|퇴임|취임|사임|해임|신규상장)/.test(String(reason).replace(/\s+/g, ''))) { lastR = null; return; }
      if (reason && /^(취득\/?처분|취득|처분)$/.test(String(reason).replace(/\s+/g, ''))) reason = null; // 머리칸 낱말
      // 주식 종류 칸이 전환사채권·신주인수권부사채권 같은 주식 아닌 증권이면 앱 해석처럼 세지 않습니다(비엘팜텍 12/28 상상콘텐츠투자조합 -353,774).
      if (row.some(function (c) { var x = String(c).replace(/\s+/g, ''); return x && x !== String(reason || '').replace(/\s+/g, '') && x.length <= 20 && NONSTOCK_RE.test(x) && !/\([+\-－]\)$/.test(x); })) { lastR = null; return; }
      // 앞 줄 사유를 이어 쓰는 건 칸이 합쳐져(rowspan) 이 줄의 칸 수가 모자랄 때만입니다. 방법 칸에 '-'가 적힌 줄(특별관계자 추가에 따른 증감 등: 드림인사이트 12/24 케이 바이오테크 조합)은 거래가 아닙니다.
      var full = row.length >= maxLen;
      if (reason) lastR = reason; else reason = full ? null : lastR;
      if (!reason) return;
      var vals = row.map(function (c) { var x = String(c).replace(/\s+/g, ''); return x === '-' ? 0 : num_(x); });
      var found = false;
      for (var i = 0; i + 2 < vals.length && !found; i++) {
        var a = vals[i], dlt = vals[i + 1], b = vals[i + 2];
        if (a == null || dlt == null || b == null || !dlt) continue;
        if (Math.abs(a + dlt - b) <= 1 && (Math.abs(dlt) >= 1) && dlt === Math.round(dlt) && !/\d{4}[.\-\/년]/.test(row[i + 1])) { // 주식 수는 정수(소수는 보유비율)
          found = true;
          // 같은 줄(변동 전·증감·변동 후가 같은 줄)이 요약표와 세부표에 두 번 실리면 한 번만
          var who2 = tWho || row.filter(function (c) { return /[가-힣A-Za-z]/.test(c) && c !== reason && !/(주식|보통주|우선주|의결권|종류)/.test(c); })[0] || '';
          var rk2 = who2.replace(/\s+/g, '') + '|' + reasonKind_(reason) + '|' + a + '|' + dlt + '|' + b;
          if (!seenRow[rk2]) { seenRow[rk2] = 1; sum[reasonKind_(reason)] += Math.abs(dlt); rowsN++; var pk2 = k === 'own' ? '#self' : personKey_(who2), rk = reasonKind_(reason); if (pk2 && (rk === 'B' || rk === 'S')) { var po = per2[pk2] || (per2[pk2] = { B: 0, S: 0 }); po[rk] += Math.abs(dlt); } }
        }
      }
      if (!found && /(매수|매도|증여|수증)/.test(reason) && vals.filter(function (v) { return v != null; }).length >= 3) bad++;
    });
  });
  // 같은 사람의 매수·매도 수량이 같으면(합계 변동 0) 이쪽 해석에서도 둘 다 뺍니다.
  var z2 = Object.keys(per2).filter(function (k) { return per2[k].B > 0 && per2[k].B === per2[k].S; });
  z2.forEach(function (k) { sum.B -= per2[k].B; sum.S -= per2[k].S; });
  var mine = { B: 0, S: 0, GO: 0, GI: 0 };
  (parsed.l || []).forEach(function (l) { var c = l.c === 'B' && NOTBUY_RE.test(l.r || '') ? 'X' : l.c; if (c in mine) mine[c] += Math.abs(l.q || 0); });
  var diff = ['B', 'S', 'GO', 'GI'].filter(function (c) { return Math.abs(sum[c] - mine[c]) > Math.max(1, sum[c] * 0.005); });
  var o2 = { kind: k, src: sum, app: mine, rows: rowsN, bad: bad };
  if (z2.length) o2.net0 = z2.length;
  o2.ok = !rowsN && !(parsed.l || []).length ? null : !diff.length;
  if (diff.length) o2.why = diff.map(function (c) { return ({ B: '매수', S: '매도', GO: '증여', GI: '수증' })[c] + ' 원문 ' + sum[c] + '주, 앱 ' + mine[c] + '주'; }).join(' · ');
  return o2;
}

function tables_(xml) {
  var out = [];
  var tre = /<TABLE\b[\s\S]*?<\/TABLE>/gi, tm;
  while ((tm = tre.exec(xml))) {
    var rows = [], rre = /<TR\b[^>]*>([\s\S]*?)<\/TR>/gi, rm;
    while ((rm = rre.exec(tm[0]))) {
      var cells = [], cre = /<(TD|TH|TE|TU)\b[^>]*>([\s\S]*?)<\/\1>/gi, cm;
      while ((cm = cre.exec(rm[1]))) cells.push(cellText_(cm[2]));
      if (cells.length) rows.push(cells);
    }
    if (rows.length) out.push(rows);
  }
  return out;
}

function cellText_(s) {
  return String(s)
    .replace(/<BR\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(Number(n)); })
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

var NOTBUY_RE = /(선택권|청구권|행사|인수권|전환)/; // 주식매수선택권 행사 등은 장내 매수가 아님
var NONSTOCK_RE = /(사채|신주인수권|예탁증권|옵션|선물|스왑|파생|교환|전환권)/;
var DATE_RE = /(\d{4})\s*[.\-\/년]\s*(\d{1,2})\s*[.\-\/월]\s*(\d{1,2})/;
var REASON_RE = /^(장내|장외|시간외|블록|대량)?\s*(매수|매도|취득|처분|증여|수증|상속|신규|유상|무상|행사|전환|합병|분할|대여|차입|반환|담보|소각|배당|교환|인수|매입|기타)/;

/**
 * 변동내역 표(소유상황보고서의 세부변동내역, 대량보유의 세부변동내역, 최대주주등 변동내역) → 매수·증여 줄
 * 칸 순서가 보고서마다 달라도 되도록, 변동사유 칸과 "변동전 ± 증감 = 변동후"가 맞는 세 수를 찾습니다.
 */
function parseOwn_(tables, kind) {
  var lines = [], n = 0;
  tables.forEach(function (rows) {
    var maxLen = 0, lastWho = '', tableWho = '';
    rows.forEach(function (c) {
      if (c.length > maxLen) maxLen = c.length;
      // 사람마다 표를 따로 두고 맨 위에 "성명 | 홍길동"으로 적는 신고서(최대주주등소유주식변동신고서 등)
      for (var ci = 0; ci + 1 < c.length && !tableWho; ci++) if (/^성\s*명$/.test(c[ci].replace(/\s+/g, '')) && /[가-힣A-Za-z]/.test(c[ci + 1]) && c[ci + 1].length <= 40) tableWho = c[ci + 1].trim();
    });
    // 머리행에서 "증감"과 "변동 후" 칸의 순서를 봅니다. 없으면 보고서 종류별 기본 순서.
    var order = kind === 'mx' ? null : 'bqa';
    for (var h = 0; h < rows.length; h++) {
      var qi = -1, ai = -1;
      rows[h].forEach(function (c, ci) {
        var t = c.replace(/\s+/g, '');
        if (qi < 0 && /^증감/.test(t)) qi = ci;
        if (ai < 0 && /^(변동후|이번보고서)/.test(t)) ai = ci;
      });
      if (qi >= 0 && ai >= 0) { order = qi < ai ? 'bqa' : 'baq'; break; }
    }
    rows.forEach(function (cells) {
      var ri = -1, sign = 0;
      for (var i = 0; i < cells.length; i++) {
        var c = cells[i];
        var sm = c.match(/\(\s*([+\-－])\s*\)\s*$/);
        if (sm && /[가-힣]/.test(c) && !/합\s*계|소\s*계/.test(c)) { ri = i; sign = sm[1] === '+' ? 1 : -1; break; }
      }
      if (ri < 0) {
        for (var i2 = 0; i2 < cells.length; i2++) {
          var c2 = cells[i2].replace(/\s+/g, '');
          if (c2.length <= 20 && REASON_RE.test(c2)) { ri = i2; break; }
        }
      }
      // 취득/처분방법 칸이 '-'이고 사유가 비고에만 적힌 줄(예: 아셈스 "배우자 증여"): 날짜가 있는 줄에서 짧은 사유 글을 찾습니다.
      if (ri < 0 && cells.some(function (x) { return DATE_RE.test(x); }) && cells.some(function (x) { return /^\s*[-－]\s*$/.test(x); })) {
        for (var i3 = cells.length - 1; i3 >= 0; i3--) {
          var c3 = cells[i3].replace(/\s+/g, '');
          if (c3.length <= 30 && /(증여|수증|장내매수|장내매도|매수|매도)/.test(c3) && !/(사유|방법|비고|단가)/.test(c3)) { ri = i3; break; }
        }
      }
      if (ri < 0) return;
      var reason = cells[ri].replace(/\s+/g, '');
      var date = null, dDist = 99, kindTxt = '', who = '', nums = [], pairs = {};
      for (var k = 0; k < cells.length; k++) {
        if (k === ri) continue;
        var cv = cells[k];
        // 단가 칸 앞뒤 군더더기: "취득 1,023"(아진전자부품), "2,567.5( )"(드림인사이트) → 숫자만
        var cm = cv.match(/^\s*(?:취득|처분|매수|매도|매입)\s*([\d,]+(?:\.\d+)?)\s*(?:원)?\s*$/) || cv.match(/^\s*([\d,]+(?:\.\d+)?)\s*\(\s*\)\s*$/);
        if (cm) cv = cm[1];
        var dm = cv.match(DATE_RE);
        // 생년월일 칸도 날짜 모양이라, 변동사유 칸에 가장 가까운 날짜를 변동일로 봅니다.
        if (dm) { if (Math.abs(k - ri) < dDist) { dDist = Math.abs(k - ri); date = dm[1] + pad2_(dm[2]) + pad2_(dm[3]); } continue; }
        var isText = /[가-힣A-Za-z]/.test(cv) && !/^[\d,.\-\s()△%]+$/.test(cv);
        if (isText) {
          if (k < ri && !who && cv.length <= 40) who = cv;
          else if (k > ri && !kindTxt) kindTxt = cv;
          continue;
        }
        // 처음 산 경우 변동 전 칸이 '-'로 적혀 있어 0으로 읽습니다(예: 오스코텍 신규 1,500주).
        // 단가 칸에 숫자 두 줄("45,317" 위, "(974)" 아래)이 있으면 절대 이어 붙이지 않습니다. 윗줄을 쓰되, 윗줄이 증감 수량과 같으면 괄호 안 값을 단가로 봅니다(한국토지신탁 심창우 사례).
        var pm = cv.match(/^\s*([\d,]+(?:\.\d+)?)\s*\(\s*([\d,]+(?:\.\d+)?)\s*\)\s*$/);
        if (pm && (k > ri || kind !== 'own')) { pairs[nums.length] = num_(pm[2]); nums.push(num_(pm[1])); continue; }
        if (k > ri || kind !== 'own') nums.push(/^\s*[-－]\s*$/.test(cv) ? 0 : num_(cv));
      }
      // 이름 칸이 위 줄과 합쳐져(rowspan) 빠진 줄은 위 줄의 이름을 이어 씁니다.
      if (who && cells.length >= maxLen - 1) lastWho = who;
      else if (!who && cells.length < maxLen && lastWho) who = lastWho;
      if (!who && tableWho) who = tableWho;
      if (kindTxt && NONSTOCK_RE.test(kindTxt)) return;
      // 신규상장(+)·신규선임·임원퇴임 줄은 보고 대상에 들고 난 것이지 거래가 아니라 그 줄 전체를 건너뜁니다.
      if (/(신규상장|선임|퇴임|취임|사임|해임)/.test(reason)) return;
      var tri = triple_(nums, sign, order);
      if (!tri) return;
      if (tri.pi != null && pairs[tri.pi] != null && Math.abs(tri.p) === Math.abs(tri.q)) tri.p = pairs[tri.pi];
      n++;
      var s = tri.q > 0 ? 1 : -1;
      var cls = null;
      // "시간외매매(+)"·"장외매매(+)"처럼 방향만 적힌 매매도 매수·매도입니다(씨아이테크 씨엔씨기술 16,666주).
      var trade = /매매/.test(reason) && !/(신탁|위탁|계약)/.test(reason);
      if ((/(매수|매입)/.test(reason) || trade) && !NOTBUY_RE.test(reason) && s > 0) cls = 'B';
      else if (/(증여|수증)/.test(reason)) cls = s > 0 ? 'GI' : 'GO';
      else if ((/(매도|처분)/.test(reason) || trade) && !/(소각|반환|상환|담보|대여|합병|분할|교환|전환)/.test(reason) && s < 0) cls = 'S';
      if (!cls) return;
      lines.push({ c: cls, r: reason, d: date || '', w: who.replace(/\s+/g, ' ').slice(0, 30), k: kindTxt.slice(0, 20), b: tri.b, q: tri.q, a: tri.a, p: tri.p });
    });
  });
  // 같은 줄(변동 전·증감·변동 후까지 같은 줄)이 요약표와 세부표에 두 번 실리면 한 번만
  var seenL = {};
  lines = lines.filter(function (l) { var k = l.c + '|' + l.d + '|' + l.w + '|' + l.b + '|' + l.q + '|' + l.a; if (seenL[k]) return false; seenL[k] = 1; return true; });
  // 같은 사람이 한 공시에서 판 수량과 산 수량이 같으면(합계 변동 0) 결국 거래가 없는 것으로 봅니다(셀트리온 이상준 4,000주 매도 뒤 4,000주 매수).
  var z = net0_(lines);
  if (z.length) lines = lines.filter(function (l) { return !((l.c === 'B' || l.c === 'S') && z.indexOf(personKey_(l.w || '') || '#self') >= 0); });
  var out = { t: kind, n: n, l: lines, s: 1 }; // s: 매도 줄도 담은 해석
  if (z.length) out.net0 = z;
  var rt = ratio_(tables); if (rt) out.ratio = rt; // 직전→이번 보고서 비율(대량보유·소유상황보고서)
  var fund = fundTable_(tables);
  if (fund) out.fund = fund;
  return out;
}

/** 한 공시에서 매수 수량 합과 매도 수량 합이 같은 사람(personKey_) 목록. 매수가 사실상 없던 것으로 봅니다. */
function net0_(lines) {
  var by = {};
  (lines || []).forEach(function (l) {
    if (l.c !== 'B' && l.c !== 'S') return;
    if (l.c === 'B' && NOTBUY_RE.test(l.r || '')) return;
    var k = personKey_(l.w || '') || '#self'; // 소유상황보고서는 이름 칸 없이 보고자 한 사람
    var o = by[k] || (by[k] = { B: 0, S: 0 }); o[l.c] += Math.abs(l.q || 0);
  });
  return Object.keys(by).filter(function (k) { return by[k].B > 0 && by[k].B === by[k].S; });
}

/** 대량보유: 직전 보고서 → 이번 보고서 보유비율(%) */
function ratio_(tables) {
  var b = null, a = null;
  var last = function (cells) {
    for (var i = cells.length - 1; i > 0; i--) {
      var t = cells[i].replace(/[%\s]/g, '');
      if (/^\d{1,3}(\.\d+)?$/.test(t) && Number(t) <= 100) return Number(t);
    }
    return null;
  };
  tables.forEach(function (rows) {
    rows.forEach(function (cells) {
      var h = cells.slice(0, 2).join('').replace(/\s+/g, '');
      if (b == null && /직전보고서/.test(h)) b = last(cells);
      else if (a == null && /이번보고서/.test(h)) a = last(cells);
    });
  });
  return a != null ? { b: b, a: a } : null;
}

/** 자산운용사·연기금·외국계 운용사 같은 기관 보고자 */
var INST_RE = /(자산운용|투자운용|투자자문|운용\s*(주식회사|\(주\))?$|연금|공제회|기금|투자신탁|증권(주식회사|\(주\))?$|보험|은행|Asset|Invest(ment)?s?\s*Manage|Advis[oe]rs?|Fund|Securities|Bank|Pension|Capital\s*(Research|Group|Manage)|BlackRock|Vanguard|Fidelity|Morgan\s*Stanley|JP\s*Morgan|Goldman|Norges|\bGIC\b|GIC\s*Private|Temasek|Wellington|T\.?\s*Rowe|Invesco|State\s*Street|Schroder|Templeton|Dimensional|First\s*Eagle|Lazard|Allianz|Amundi|\bUBS\b|Nomura|Citi(group|bank))/i;
// 영문·음역 법인명(PLC, Limited, LLC, LP, Trust, Investors …)은 운용사·펀드로 봅니다. 다만 Holdings·Corporation처럼 사업회사로 보이는 이름은 뺍니다.
// LEI(법인식별기호, 영문·숫자 20자리)가 보고자 이름 자리에 오면 기관으로 봅니다.
var INST_EN_RE = /(\bPLC\b|\bLimited\b|\bLtd\.?|\bL\.?L\.?C\.?|\bL\.?P\.?$|\bTrust\b|Investors?\b|Investments?\b|Management|\bPartners,?\s*L\.?P|피엘씨|리미티드|엘엘씨|엘피$|트러스트|인베스터스|인베스트먼트|매니지먼트|펀드)/i;
var BIZ_RE = /(Holdings?|Corporation|Corp\.?|Co\.,?\s*Ltd|홀딩스|코퍼레이션|컴퍼니|주식회사$)/i;
var LEI_RE = /^[0-9A-Z]{18}[0-9]{2}$/;
// 사용자가 검증 화면에서 고른 값: 접수번호 → { B, S, GO, GI } (주식 수). 저장소 fix/fix.json 에서 읽습니다.
var FIX = {}, FIXH = '';
var DUP = {}; // 중복 확인 화면에서 고른 짝: 키 → { v: 'same'|'diff', sc, c, a: {n, d, q}, b: {n, d, q} }
function dupKey_(a, b) { return a.c + '|' + Math.abs(a.q) + '|' + [a.n + '@' + a.d, b.n + '@' + b.d].sort().join('|'); }
var FIX_CLS = ['B', 'S', 'GO', 'GI'];
function fixDoc_(n, d) {
  var f = FIX[n];
  if (!f || !d || !Array.isArray(d.l)) return d;
  var l0 = d.l, out = [];
  FIX_CLS.forEach(function (c) {
    var mine = l0.filter(function (l) { return l.c === c; });
    if (f[c] == null) { out = out.concat(mine); return; }
    var q = Math.abs(Number(f[c]) || 0);
    if (!q) return;
    var have = 0, money = 0, pq = 0;
    mine.forEach(function (l) { have += Math.abs(l.q || 0); if (l.p) { money += Math.abs(l.q) * l.p; pq += Math.abs(l.q); } });
    if (have === q && mine.length) { out = out.concat(mine); return; }
    var base = mine[0] || l0[0] || {};
    var sg = c === 'S' || c === 'GO' ? -1 : 1;
    out.push({ c: c, r: base.c === c ? base.r : (c === 'B' ? '장내매수(+)' : c === 'S' ? '장내매도(-)' : c === 'GO' ? '증여(-)' : '수증(+)'), d: base.d || '', w: base.w || '', k: base.k || '', b: null, q: sg * q, a: null, p: pq ? money / pq : (base.p || null), fx: 1 });
  });
  out = out.concat(l0.filter(function (l) { return FIX_CLS.indexOf(l.c) < 0; }));
  var o = JSON.parse(JSON.stringify(d));
  o.l0 = l0; o.l = out; o.fx = f;
  return o;
}
var INST_V = 35; // 기관·중복 판단 규칙 버전(바뀌면 종목검색 결과를 다시 만듦)
function isInst_(name) {
  var s = String(name || '').trim();
  if (!s) return false;
  if (INST_RE.test(s) || LEI_RE.test(s.replace(/\s/g, ''))) return true;
  return INST_EN_RE.test(s) && !BIZ_RE.test(s);
}

/**
 * 숫자 목록에서 변동전 ± 증감 = 변동후 가 되는 세 수를 찾습니다(가까운 것부터).
 * order가 'bqa'면 (전, 증감, 후), 'baq'면 (전, 후, 증감) 순서로만 보고,
 * 모르면 두 순서를 다 보되 증감이 작은 쪽을 고릅니다. 뒤따르는 정수는 단가로 봅니다.
 */
function triple_(nums, sign, order) {
  var idx = [];
  nums.forEach(function (v, i) { if (v != null && Math.abs(v - Math.round(v)) < 1e-9) idx.push(i); });
  var best = null;
  for (var a = 0; a < idx.length; a++) for (var b = a + 1; b < idx.length; b++) for (var c = b + 1; c < idx.length; c++) {
    var i = idx[a], j = idx[b], k = idx[c];
    if (best && k - i > best.span) continue;
    var x = nums[i], y = nums[j], z = nums[k];
    var cands = order === 'bqa' ? [[x, y, z]] : order === 'baq' ? [[x, z, y]] : [[x, y, z], [x, z, y]];
    cands.forEach(function (cd) {
      var B = cd[0], Q = cd[1], A = cd[2];
      if (!Q || B < 0 || A < 0) return;
      var signs = sign ? [sign] : (Q < 0 ? [-1] : [1, -1]);
      signs.forEach(function (sg) {
        var qq = sg * Math.abs(Q);
        if (Math.abs(B + qq - A) >= 0.5) return;
        var span = k - i;
        if (!best || span < best.span || (span === best.span && Math.abs(qq) < Math.abs(best.q)))
          best = { span: span, end: k, b: B, q: qq, a: A };
      });
    });
  }
  if (!best) return null;
  var p = null, pi = null;
  for (var m = best.end + 1; m < nums.length; m++) {
    var v = nums[m];
    // 단가는 정수가 보통이고, 소수점 단가(2,567.5원)는 100원 이상·소수 둘째 자리까지만(비율 칸과 헷갈리지 않게)
    if (v != null && v >= 1 && v < 1e8 && (Math.abs(v - Math.round(v)) < 1e-9 || (v >= 100 && Math.abs(v * 100 - Math.round(v * 100)) < 1e-6))) { p = v; pi = m; break; }
    if (v != null) break;
  }
  return { b: best.b, q: best.q, a: best.a, p: p, pi: pi };
}

/** 거래계획보고서 → { c: 'B'|'G'|'S'|'?', q, p, amt, per, pur, typ } */
function parsePlan_(tables, xml) {
  var info = { t: 'plan', c: '?', q: null, p: null, amt: null, per: '', pur: '', typ: '' };
  var LBL = [
    ['pur', /거래\s*의?\s*목적/],
    ['typ', /(거래\s*의?\s*(유형|종류|방법|구분)|취득\s*[·ㆍ\/]?\s*처분\s*(의\s*)?(방법|구분|유형)|매매\s*유형)/],
    ['amt', /(거래|예정|취득|처분|예상)[^가-힣]*(예정\s*|예상\s*)?(금액|가액)/],
    ['q', /(거래|예정|취득|처분|예상)[^가-힣]*(예정\s*|예상\s*)?(수량|주식\s*수)/],
    ['p', /(거래|예정|취득|처분|예상)[^가-힣]*(예정\s*|예상\s*)?(단가|가격)/],
    ['per', /(거래|예정)\s*(예정\s*)?기간/]
  ];
  var TYP_RE = /(매수|매도|취득|처분|증여|수증|상속|장내|장외|시간외|블록)/;
  function lab(s) {
    s = String(s || '');
    if (s.length >= 40) return null;
    for (var i = 0; i < LBL.length; i++) if (LBL[i][1].test(s)) return LBL[i][0];
    return null;
  }
  // 항목명처럼 보이는 칸(값이 아닌 칸)
  function isLabel(s) {
    s = String(s || '').replace(/\s+/g, '');
    if (!s) return false;
    if (lab(s)) return true;
    return !/\d/.test(s) && /(종류|목적|유형|방법|가격|단가|수량|금액|가액|기간|일자|구분|비고|시작일|종료일|성명|관계|사유|근거)(\(.*\))?\*?$/.test(s);
  }
  function put(k, v) {
    v = String(v == null ? '' : v).trim();
    if (!v || v === '-' || isLabel(v)) return;
    if (k === 'q' || k === 'p' || k === 'amt') {
      if (!/\d/.test(v)) return;
      var n = krw_(v);
      if (n && !info[k]) info[k] = n;
    } else if (k === 'per') {
      if (!info.per && DATE_RE.test(v)) info.per = v.slice(0, 60);
    } else if (k === 'typ') {
      if (!info.typ && TYP_RE.test(v)) info.typ = v.slice(0, 40);
    } else if (!info[k]) info[k] = v.slice(0, 80);
  }
  tables.forEach(function (rows) {
    rows.forEach(function (cells, ri) {
      // (1) 머리행 아래에 값 행이 있는 형태. 바로 아래가 또 머리행(시작일·종료일 등)이면 건너뜁니다.
      var labs = cells.map(lab);
      var cnt = labs.filter(function (x) { return x; }).length;
      if (cnt >= 2) {
        for (var nr = ri + 1; nr <= ri + 3 && nr < rows.length; nr++) {
          var nx = rows[nr];
          var nlab = nx.filter(isLabel).length;
          if (nlab * 2 >= nx.length) continue;
          if (nx.length >= cells.length) {
            // 마지막 머리칸이 합쳐진 칸(예: 거래기간 = 시작일·종료일)이면 남은 값을 이어 붙입니다.
            labs.forEach(function (k, ci) {
              if (!k) return;
              var v = (ci === cells.length - 1 && nx.length > cells.length) ? nx.slice(ci).join(' ~ ') : nx[ci];
              put(k, v);
            });
          }
          break;
        }
      }
      // (2) 항목명 한 칸 다음 줄에 값 한 칸 (예: 거래목적 // 증여로 인한 수증)
      if (cells.length === 1 && lab(cells[0]) && rows[ri + 1] && rows[ri + 1].length === 1) put(lab(cells[0]), rows[ri + 1][0]);
      // (3) 항목명 | 값 이 나란히 있는 형태
      for (var ci = 0; ci + 1 < cells.length; ci++) {
        var k = lab(cells[ci]);
        if (k) put(k, cells[ci + 1]);
      }
    });
  });
  // DART 거래계획보고서의 "(2) 거래수량 및 거래금액" 표: 줄마다 거래방법·종류·수량·단가·금액
  var plan = planTable_(tables);
  if (plan) {
    if (plan.q) info.q = plan.q;
    // 계획 표에 단가·금액이 없으면(증여 등) 다른 표(직전 거래내역)에서 읽은 값을 쓰지 않습니다.
    info.amt = plan.amt || null;
    info.p = plan.p || null;
    if (plan.typ) info.typ = plan.typ;
    if (plan.per) info.per = plan.per;
    if (plan.who && plan.who.length) info.who = plan.who.slice(0, 8);
  }
  // "라. 거래규모 판단": 발행주식 총수(J), 거래 특정증권등의 수(P), 거래비율(%)
  tables.forEach(function (rows) {
    rows.forEach(function (cells, ri) {
      var t = cells.join(' ').replace(/\s+/g, '');
      if (t.indexOf('발행주식총수') >= 0 && t.indexOf('거래비율') >= 0 && rows[ri + 1]) {
        var v = rows[ri + 1].map(num_).filter(function (x) { return x != null; });
        if (v.length >= 3) info.scale = { total: v[0], shares: v[1], pct: v[2] };
      }
    });
  });

  // 기간을 못 찾았으면 "기간·시작·종료"가 있는 행의 날짜들을 모읍니다.
  if (!info.per) {
    tables.forEach(function (rows) {
      rows.forEach(function (cells) {
        if (info.per) return;
        var joined = cells.join(' ');
        if (!/(기간|시작|종료)/.test(joined)) return;
        var ds = [];
        cells.forEach(function (c) { var m = c.match(DATE_RE); if (m) ds.push(m[1] + '.' + pad2_(m[2]) + '.' + pad2_(m[3])); });
        if (ds.length) info.per = ds.slice(0, 2).join(' ~ ');
      });
    });
  }
  var text = cellText_(xml);
  var typText = info.typ || '';
  var c = '?';
  if (/(증여|수증)/.test(typText)) c = 'G';
  else if (/(매수|취득)/.test(typText)) c = 'B';
  else if (/(매도|처분)/.test(typText)) c = 'S';
  else {
    var b = /(장내매수|장외매수|매수\s*예정|취득\s*예정)/.test(text);
    var g = /증여/.test(text);
    var s = /(장내매도|장외매도|매도\s*예정|처분\s*예정)/.test(text);
    if (g && !b) c = 'G'; else if (b && !s) c = 'B'; else if (s && !b && !g) c = 'S';
  }
  info.c = c;
  if (!info.amt && info.q && info.p) info.amt = info.q * info.p;
  return info;
}

/* ===================== 네이버 금융 ===================== */

function parseNaver_(html) {
  var out = { cap: null, price: null, sector: '' };
  var m = html.match(/id="_market_sum"[^>]*>([\s\S]*?)<\/em>\s*억/);
  if (m) out.cap = eokText_(cellText_(m[1]) + '억');
  var p = html.match(/class="no_today"[\s\S]*?class="blind">([\d,]+)</);
  if (p) out.price = Number(p[1].replace(/,/g, ''));
  var s = html.match(/type=upjong&(?:amp;)?no=\d+"[^>]*>([^<]+)</);
  if (s) out.sector = cellText_(s[1]);
  var pe = html.match(/id="_per"[^>]*>([\d.,\-]+)</), pb = html.match(/id="_pbr"[^>]*>([\d.,\-]+)</);
  if (pe) out.per = Number(pe[1].replace(/,/g, '')) || null;
  if (pb) out.pbr = Number(pb[1].replace(/,/g, '')) || null;
  out.pf = parseProfile_(html);
  return out;
}

/** 네이버 금융 종목 화면의 기업개요와 기업실적분석(연간·분기 매출액·영업이익) */
function parseProfile_(html) {
  var pf = { sum: [], per: [], na: 0, rev: [], op: [], ni: [] };
  var sm = html.match(/summary_info[^>]*>([\s\S]*?)<\/div>/);
  if (sm) {
    var pre = /<p\b[^>]*>([\s\S]*?)<\/p>/gi, pm;
    while ((pm = pre.exec(sm[1]))) { var t = cellText_(pm[1]); if (t) pf.sum.push(t); }
  }
  var sec = html.match(/class="section cop_analysis"[\s\S]*?<\/table>/);
  if (!sec) return pf;
  var tb = sec[0];
  var na = tb.match(/colspan="(\d+)"[^>]*>\s*(?:<[^>]+>\s*)*최근\s*연간/);
  pf.na = na ? Number(na[1]) : 4;
  var head = (tb.match(/<thead[\s\S]*?<\/thead>/) || [''])[0];
  var tre = /<th\b[^>]*>([\s\S]*?)<\/th>/gi, tm;
  while ((tm = tre.exec(head))) {
    var t2 = cellText_(tm[1]);
    if (/\d{4}\.\d{2}/.test(t2)) pf.per.push(t2.replace(/\s+/g, ''));
  }
  var rre = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, rm;
  while ((rm = rre.exec(tb))) {
    var th = rm[1].match(/<th\b[^>]*>([\s\S]*?)<\/th>/);
    if (!th) continue;
    var name = cellText_(th[1]).replace(/\s+/g, '');
    var key = name === '매출액' ? 'rev' : name === '영업이익' ? 'op' : name === '당기순이익' ? 'ni' : null;
    if (!key || pf[key].length) continue;
    var tdre = /<td\b[^>]*>([\s\S]*?)<\/td>/gi, td;
    while ((td = tdre.exec(rm[1]))) { var v = cellText_(td[1]).replace(/,/g, ''); pf[key].push(v === '' || isNaN(Number(v)) ? null : Number(v)); }
  }
  return pf;
}

/** 종목설명 버튼: 기업개요와 연간·분기 실적. 시트를 읽지 않고 빠른 캐시만 씁니다. */
function getProfile(code) {
  code = String(code || '').replace(/[^\dA-Za-z]/g, '');
  var hit = null;
  try { hit = CacheService.getScriptCache().get('pf7:' + code); } catch (e) {}
  if (hit) { var o = JSON.parse(hit); o.code = code; return o; }
  var m = { pf: fetchProfile_(code) };
  var r = UrlFetchApp.fetch('https://finance.naver.com/item/main.naver?code=' + code, { muteHttpExceptions: true, timeoutSec: 15, headers: { 'User-Agent': 'Mozilla/5.0' } });
  var base = parseNaver_(r.getContentText('EUC-KR'));
  if (!m.pf.sum.length && base.pf) m.pf.sum = base.pf.sum;
  if (!m.pf.per.length && base.pf && base.pf.per.length) { ['per', 'na', 'rev', 'op', 'ni'].forEach(function (k) { m.pf[k] = base.pf[k]; }); }
  m.sector = base.sector; m.cap = base.cap;
  if (base.per || base.pbr) m.pf.now = { per: base.per || null, pbr: base.pbr || null };
  m.at = Utilities.formatDate(new Date(), CFG.TZ, 'MM/dd HH:mm');
  savePf_(code, m);
  return { code: code, pf: m.pf, sector: m.sector || '', cap: m.cap || null, at: m.at, note: m.pf.note || '' };
}

/**
 * 실적: 네이버 증권 모바일의 연간·분기 재무 JSON
 * 기업개요: 네이버 금융 종목 화면 → 안 되면 종목분석(와이즈리포트) 화면
 */
function fetchProfile_(code) {
  var pf = { sum: [], per: [], na: 0, rev: [], op: [], ni: [], note: '' };
  var H = { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://m.stock.naver.com/' };
  var reqs = [
    { url: 'https://m.stock.naver.com/api/stock/' + code + '/finance/annual', muteHttpExceptions: true, timeoutSec: 15, headers: H },
    { url: 'https://m.stock.naver.com/api/stock/' + code + '/finance/quarter', muteHttpExceptions: true, timeoutSec: 15, headers: H },
    { url: 'https://navercomp.wisereport.co.kr/v2/company/c1010001.aspx?cmp_cd=' + code, muteHttpExceptions: true, timeoutSec: 15, headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.naver.com/' } }
  ];
  var rs = [];
  try { rs = UrlFetchApp.fetchAll(reqs); } catch (e) { pf.note = '네이버 접속 실패: ' + e.message; return pf; }
  var codes = rs.map(function (r) { return r.getResponseCode(); });
  var a = finJson_(rs[0]), q = finJson_(rs[1]);
  pf.per = a.per.concat(q.per); pf.na = a.per.length;
  ['rev', 'op', 'ni'].forEach(function (k) { pf[k] = a[k].concat(q[k]); });
  var wise = '';
  try { wise = rs[2].getContentText('UTF-8'); pf.sum = wiseSummary_(wise); } catch (e) {}
  // 증권사 컨센서스: 앞으로 3년(예상) 매출·영업이익 (와이즈리포트 Financial Summary)
  try {
    var est = consensus_(code, wise);
    if (est.per.length) {
      var have = {};
      a.per.forEach(function (t, i) { have[t.slice(0, 4)] = i; });
      est.per.forEach(function (t, i) {
        var y = t.slice(0, 4), at = have[y];
        if (at != null) { if (/\(E\)/.test(a.per[at])) { a.rev[at] = est.rev[i]; a.op[at] = est.op[i]; a.ni[at] = est.ni[i]; } return; }
        a.per.push(t); a.rev.push(est.rev[i]); a.op.push(est.op[i]); a.ni.push(est.ni[i]);
      });
      pf.per = a.per.concat(q.per); pf.na = a.per.length;
      ['rev', 'op', 'ni'].forEach(function (k) { pf[k] = a[k].concat(q[k]); });
      pf.estSrc = 'FnGuide 컨센서스(와이즈리포트)';
    }
    if (est.val && est.val.length) pf.val = est.val.slice(-5);
    if (est.valE && est.valE.length) pf.valE = est.valE;
  } catch (e) { pf.estNote = String(e.message || e); }
  // 증권사 리포트 (네이버 리서치)
  try { var rp = reports_(code); pf.repNote = rp.diag; pf.reports = rp.slice(); } catch (e) { pf.reports = []; pf.repNote = String(e.message || e); }
  if (!pf.per.length || !pf.sum.length) pf.note = '응답 코드 ' + codes.join('/');
  return pf;
}

/** 와이즈리포트 Financial Summary(연간)에서 (E) 열만: 매출액·영업이익·당기순이익 (억원) */
function consensus_(code, wiseHtml) {
  var out = { per: [], rev: [], op: [], ni: [] };
  var m = String(wiseHtml || '').match(/encparam\s*[:=]\s*['"]([^'"]+)['"]/);
  var url = 'https://navercomp.wisereport.co.kr/v2/company/ajax/cF1001.aspx?cmp_cd=' + code + '&fin_typ=0&freq_typ=Y' + (m ? '&encparam=' + encodeURIComponent(m[1]) : '');
  var r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, timeoutSec: 15, headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://navercomp.wisereport.co.kr/v2/company/c1010001.aspx?cmp_cd=' + code } });
  var tb = tables_(r.getContentText('UTF-8'));
  tb.forEach(function (rows) {
    if (out.per.length) return;
    var hi = -1, hd = null;
    for (var i = 0; i < rows.length && hi < 0; i++) if (rows[i].some(function (c) { return /\d{4}\/\d{2}/.test(c); })) { hi = i; hd = rows[i]; }
    if (hi < 0) return;
    var cols = [];
    hd.forEach(function (c, ci) { var mm = c.match(/(\d{4})\/(\d{2})/); if (mm) cols.push({ ci: ci, t: mm[1] + '.' + mm[2], e: /\(E\)|추정|컨센서스/.test(c) }); });
    var pick = function (re) {
      for (var k = hi + 1; k < rows.length; k++) {
        if (re.test(rows[k][0].replace(/\s+/g, ''))) {
          var off = rows[k].length - hd.length;
          return cols.map(function (c) { var v = num_(rows[k][c.ci + off]); return v == null ? null : v; });
        }
      }
      return cols.map(function () { return null; });
    };
    var rv = pick(/^매출액/), op = pick(/^영업이익$/), op2 = pick(/^영업이익\(발표기준\)$/), ni = pick(/^당기순이익$/);
    op = op.map(function (v, i) { return v == null ? op2[i] : v; }); // 예상치는 "영업이익(발표기준)" 줄에만 있는 경우가 많음
    var pe = pick(/^PER/), pb = pick(/^PBR/);
    out.val = [];
    cols.forEach(function (c, i) { if (!c.e) out.val.push({ t: c.t, per: pe[i], pbr: pb[i] }); });
    out.valE = [];
    cols.forEach(function (c, i) { if (c.e) out.valE.push({ t: c.t + '(E)', per: pe[i], pbr: pb[i] }); });
    cols.forEach(function (c, i) {
      if (!c.e) return;
      out.per.push(c.t + '(E)'); out.rev.push(rv[i]); out.op.push(op[i]); out.ni.push(ni[i]);
    });
  });
  return out;
}

/** 네이버 리서치의 종목 리포트 최근 6개: 제목·증권사·날짜·링크 */
/** 증권사 종목 리포트 최근 6개(네이버 증권 리서치): 제목·증권사·날짜·링크 */
function reports_(code) {
  var r = UrlFetchApp.fetch('https://m.stock.naver.com/api/research/stock/' + code, { muteHttpExceptions: true, timeoutSec: 15, headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://m.stock.naver.com/' } });
  var j = JSON.parse(r.getContentText('UTF-8'));
  var list = Array.isArray(j) ? j : (j.result || j.researches || j.list || []);
  var out = list.filter(function (x) { return !x.itemCode || x.itemCode === code; }).slice(0, 6).map(function (x) {
    return { t: x.title || '', b: x.brokerName || '', d: String(x.writeDate || '').replace(/^20(\d\d)-(\d\d)-(\d\d).*/, '$1.$2.$3'), u: x.endUrl || ('https://m.stock.naver.com/research/company/' + x.researchId), pdf: '' };
  });
  out.diag = r.getResponseCode() + '/' + list.length;
  return out;
}

function finJson_(resp) {
  var out = { per: [], rev: [], op: [], ni: [] };
  try {
    var j = JSON.parse(resp.getContentText('UTF-8'));
    var fi = j.financeInfo || j;
    var titles = (fi.trTitleList || []).map(function (t) {
      return { key: t.key, title: String(t.title || t.key || '').replace(/\.$/, '') + (t.isConsensus === 'Y' ? '(E)' : '') };
    });
    var rows = fi.rowList || [];
    var pick = function (name) {
      var r = rows.filter(function (x) { return String(x.title || '').replace(/\s+/g, '') === name; })[0];
      return titles.map(function (t) {
        var c = r && r.columns && r.columns[t.key];
        var v = c ? String(c.value == null ? '' : c.value).replace(/,/g, '') : '';
        return v === '' || v === '-' || isNaN(Number(v)) ? null : Number(v);
      });
    };
    out.per = titles.map(function (t) { return t.title; });
    out.rev = pick('매출액'); out.op = pick('영업이익'); out.ni = pick('당기순이익');
  } catch (e) {}
  return out;
}

/** 거래계획 표: 머리행(거래방법·특정증권등의 수 …)을 찾아 아래 줄들을 오른쪽 끝에 맞춰 읽습니다(왼쪽 칸은 여러 줄 합침). */
function planTable_(tables) {
  // 계획 표("(2) 거래수량 및 거래금액")에는 거래개시일이 있고, 같은 칸 구성의 "직전 6개월간 세부거래내역" 표에는 거래일만 있습니다.
  // 먼저 거래개시일이 있는 표만 보고, 없을 때만 거래일 칸이 없는 표를 봅니다.
  var r1 = planTable0_(tables, true);
  return r1 || planTable0_(tables, false);
}
function planTable0_(tables, needStart) {
  var best = null;
  tables.forEach(function (rows) {
    if (best) return;
    for (var h = 0; h < rows.length; h++) {
      var hd = rows[h].map(function (c) { return c.replace(/\s+/g, ''); });
      var iM = idxOf_(hd, /^거래방법/), iQ = idxOf_(hd, /수\(주식수\)|^특정증권등의수/);
      if (iM < 0 || iQ < 0) continue;
      var hasStart = idxOf_(hd, /거래개시일/) >= 0, hasDay = idxOf_(hd, /^거래일/) >= 0;
      if (needStart ? !hasStart : hasDay) continue;
      var iK = idxOf_(hd, /종류/), iP = idxOf_(hd, /단가/), iA = idxOf_(hd, /^거래금액/);
      var iS = idxOf_(hd, /거래개시일/), iE = idxOf_(hd, /거래종료일/), iN = idxOf_(hd, /^비고/);
      var W = hd.length, out = { q: 0, amt: 0, p: null, typ: '', per: '', methods: {}, who: [] }, any = false;
      for (var r = h + 1; r < rows.length; r++) {
        var row = rows[r];
        if (row.length < W - 4) break;
        var off = W - row.length;
        var at = function (i) { return i >= off ? row[i - off] : null; };
        if (off === 0 && iS >= 0) {
          var s1 = String(at(iS) || '').match(DATE_RE), e1 = String(at(iE) || '').match(DATE_RE);
          if (s1 && !out.per) out.per = s1[1] + '.' + pad2_(s1[2]) + '.' + pad2_(s1[3]) + (e1 ? ' ~ ' + e1[1] + '.' + pad2_(e1[2]) + '.' + pad2_(e1[3]) : '');
        }
        var meth = String(at(iM) || '').replace(/\s+/g, '');
        if (!meth || /합계|소계/.test(meth)) continue;
        if (iK >= 0 && NONSTOCK_RE.test(String(at(iK) || ''))) continue;
        var q = num_(at(iQ));
        if (!q) continue;
        any = true;
        out.q += Math.abs(q);
        out.methods[meth] = (out.methods[meth] || 0) + Math.abs(q);
        var p = iP >= 0 ? num_(at(iP)) : null, a = iA >= 0 ? num_(at(iA)) : null;
        if (p && !out.p) out.p = p;
        if (a) out.amt += Math.abs(a);
        var note = iN >= 0 ? String(at(iN) || '').replace(/\s+/g, ' ').trim() : '';
        if (note && note !== '-' && out.who.indexOf(note) < 0) out.who.push(note);
      }
      if (any) {
        out.typ = Object.keys(out.methods).join(', ');
        if (!out.amt) out.amt = null;
        best = out;
        return;
      }
    }
  });
  return best;
}

/** "취득에 필요한 자금등의 조성내역": 자기자금·차입금·기타·계 합계와 차입처 */
function fundTable_(tables) {
  // 취득자금 조성내역: 사람(성명 칸)마다 자기자금·차입금·기타를 따로 담습니다(per).
  // 차입금은 반드시 표에 이름이 적힌 그 사람의 것으로만 씁니다. 같은 보고서의 다른 보고자 매수에 붙이면 안 됩니다(카카오게임즈 문태식 사례).
  var res = null, lenders = [], loans = [], cur = null;
  tables.forEach(function (rows) {
    rows.forEach(function (cells, h) {
      var hd = cells.map(function (c) { return c.replace(/\s+/g, ''); });
      var iO = idxOf_(hd, /^자기자금/), iL = idxOf_(hd, /^차입금/), iX = idxOf_(hd, /^기타/), iT = idxOf_(hd, /^계/), iN = idxOf_(hd, /^성명|^보고자|^명칭/);
      if (iO >= 0 && iL >= 0 && !res) {
        var o = { own: 0, loan: 0, other: 0, total: 0, per: [] };
        for (var r = h + 1; r < rows.length; r++) {
          var row = rows[r];
          if (row.length < hd.length - 1) break;
          var off = hd.length - row.length;
          var g = function (i) { return i >= off && i >= 0 ? Math.abs(num_(row[i - off]) || 0) : 0; };
          var pr = { own: g(iO), loan: g(iL), other: g(iX), total: g(iT) };
          o.own += pr.own; o.loan += pr.loan; o.other += pr.other; o.total += pr.total;
          var nm = iN >= off && iN >= 0 ? String(row[iN - off] || '').replace(/\s+/g, ' ').trim() : '';
          if (nm && !/합\s*계|소\s*계|^계$/.test(nm)) { pr.w = nm.slice(0, 40); o.per.push(pr); }
        }
        if (o.own || o.loan || o.other || o.total) res = o;
      }
      // "차입금의 경우": 대출 한 건마다 [차입자 | 갑 | 차입처 | 을] [차입금액 | 금액 | 차입기간 | 기간] 묶음. 대출을 하나씩 모읍니다(loans).
      var bIdx = -1;
      for (var bi = 0; bi + 1 < hd.length; bi++) if (/^차입자/.test(hd[bi])) bIdx = bi;
      if (bIdx >= 0) {
        var lnd = '';
        for (var ci = 0; ci + 1 < hd.length; ci++) if (/^차입처/.test(hd[ci])) lnd = cells[ci + 1].replace(/\s+/g, ' ').trim();
        cur = { b: cells[bIdx + 1].replace(/\s+/g, ' ').trim(), lender: lnd && lnd !== '-' ? lnd : '', amt: 0, per: '' };
        loans.push(cur);
        if (cur.lender && lenders.indexOf(cur.lender) < 0) lenders.push(cur.lender);
      }
      if (cur) for (var ai = 0; ai + 1 < hd.length; ai++) {
        if (/^차입금액/.test(hd[ai])) { var av = Math.abs(num_(cells[ai + 1]) || 0); if (av && !cur.amt) cur.amt = av; }
        if (/^차입기간/.test(hd[ai])) cur.per = (cur.per || cells[ai + 1].replace(/\s+/g, ' ').trim()).slice(0, 40);
      }
      if (bIdx < 0) for (var li = 0; li + 1 < hd.length; li++) if (/^차입처/.test(hd[li])) { var lv0 = cells[li + 1].replace(/\s+/g, ' ').trim(); if (lv0 && lv0 !== '-' && lenders.indexOf(lv0) < 0) lenders.push(lv0); }
    });
    cur = null; // 대출 묶음은 표마다 따로
  });
  if (res) {
    res.lv = 2; // 2: 사람별(per) + 대출 목록(loans)
    res.lenders = lenders.slice(0, 4);
    loans = loans.filter(function (l) { return l.b && l.amt > 0; });
    if (loans.length) res.loans = loans.slice(0, 30);
    res.per.forEach(function (p) {
      var mine = loans.filter(function (l) { return sameWho_(l.b, p.w); });
      if (mine.length) { p.lenders = []; mine.forEach(function (l) { if (l.lender && p.lenders.indexOf(l.lender) < 0) p.lenders.push(l.lender); }); p.lenders = p.lenders.slice(0, 3); }
    });
    if (!res.per.length) delete res.per;
  }
  return res;
}
// 이 거래자(w)의 차입금: 취득자금 표에 이름이 맞는 줄이 있을 때만. 표에 사람 구분이 없으면(per 없음) 보고서에 매수한 사람이 한 명일 때만 그 사람 것으로 봅니다.
// 카드에 붙일 차입금: 이 보고서에서 실제로 매수한 사람의 차입금만 더합니다.
function buyerFund_(d, flr) {
  if (!d || !d.fund || !d.fund.loan) return null;
  var buyers = [];
  (d.l || []).forEach(function (l) { if (l.c === 'B' && !NOTBUY_RE.test(l.r || '')) { var w = l.w || flr; if (buyers.indexOf(w) < 0) buyers.push(w); } });
  var o = { own: 0, loan: 0, other: 0, total: 0, lenders: [] };
  buyers.forEach(function (w) { var f = loanOf_(d.fund, w, buyers); if (f) { o.loan += f.loan; o.total += f.total || 0; if (f.lim) o.lim = (o.lim || 0) + f.lim; (f.lenders || []).forEach(function (x) { if (o.lenders.indexOf(x) < 0) o.lenders.push(x); }); } });
  return o.loan ? o : null;
}
function sameWho_(a, b) { var x = personKey_(a).replace(/^\(유\)|^\(사\)|^\(재\)|유한회사|유한책임회사/g, ''), y = personKey_(b).replace(/^\(유\)|^\(사\)|^\(재\)|유한회사|유한책임회사/g, ''); return !!x && !!y && (x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0); }
// 이 거래자(w)의 차입금: 취득자금 표에서 이름이 맞는 줄, 그리고 "차입금의 경우"에서 차입자가 이 사람인 대출들.
// 금액은 둘 중 큰 값(대출 목록 합계가 더 크면 그것: 우림피티에스 한민주). 이름이 맞는 줄이 없으면 붙이지 않습니다(추측 안 함).
function loanOf_(fund, w, buyers) {
  if (!fund || !fund.loan) return null;
  var mine = (fund.loans || []).filter(function (l) { return sameWho_(l.b, w); });
  var hit = (fund.per || []).filter(function (p) { return sameWho_(p.w, w); })[0];
  var tl = hit ? hit.loan || 0 : 0, ls = mine.reduce(function (x, l) { return x + l.amt; }, 0);
  if (!tl && !ls) return null;
  if (!hit && !mine.length) return null;
  var lenders = (hit && hit.lenders) || []; mine.forEach(function (l) { if (l.lender && lenders.indexOf(l.lender) < 0) lenders.push(l.lender); });
  var tot = hit ? (hit.total || (hit.own + hit.loan + hit.other)) : null;
  // 대출 목록 합계가 이번 취득자금 전체보다 크면 그건 이번에 쓴 돈이 아니라 대출 계약 한도입니다(씨아이테크 씨엔씨기술: 취득 2.2억 전액 차입, 대출 계약 5.16억).
  // 그때는 개요 표의 차입금을 이번 차입으로, 대출 목록 합계를 한도(lim)로 따로 둡니다. 아니면 둘 중 큰 값(우림피티에스 한민주 13·4·5·5억).
  var over = tot && ls > tot * 1.05;
  var loan = over ? (tl || tot) : Math.max(tl, ls);
  var o = { loan: loan, tbl: tl, list: mine.map(function (l) { return { amt: l.amt, lender: l.lender, per: l.per }; }), total: tot, lenders: lenders.slice(0, 3) };
  if (ls > loan) o.lim = ls;
  return o;
}

function idxOf_(arr, re) { for (var i = 0; i < arr.length; i++) if (re.test(arr[i])) return i; return -1; }

/** 와이즈리포트 종목분석 화면에서 "기업개요" 아래 글머리 문장들 */
function wiseSummary_(html) {
  var out = [], seen = {};
  var add = function (t) {
    t = cellText_(t);
    if (t.length < 15 || !/[가-힣]/.test(t) || /^\[?기준/.test(t) || seen[t]) return;
    seen[t] = 1; out.push(t);
  };
  // 1) 기업개요 글머리(dot_cmp)
  var re1 = /class="[^"]*dot_cmp[^"]*"[^>]*>([\s\S]*?)<\/li>/gi, m;
  while ((m = re1.exec(html)) && out.length < 6) add(m[1]);
  if (out.length) return out;
  // 2) "기업개요" 뒤쪽의 목록·문단 중 문장처럼 보이는 것
  var i = html.lastIndexOf('기업개요');
  var part = i >= 0 ? html.slice(i, i + 20000) : html;
  var re2 = /<(li|p|td)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  while ((m = re2.exec(part)) && out.length < 6) {
    var t = cellText_(m[2]);
    if (/(있음|있으며|했음|하였음|이다|함)\.?$/.test(t) || /^동사/.test(t)) add(t);
  }
  return out;
}

/** 편집기에서 실행: 오늘 거래계획보고서를 다시 읽고, 읽은 결과와 표 머리행을 실행 로그에 보여 줍니다. */
function checkPlan() {
  var ymd = ymd_(new Date());
  var list = listDay_(ymd).filter(function (x) { return kindOf_(x.report_nm) === 'plan'; });
  Logger.log('앱 버전 ' + APP_VERSION + ' / 오늘 거래계획보고서 ' + list.length + '건');
  list.slice(0, 3).forEach(function (x) {
    var txt = fetchDocs_([x.rcept_no])[x.rcept_no];
    if (txt == null) { Logger.log(x.corp_name + ' ' + x.rcept_no + ': 원문을 받지 못함'); return; }
    var tb = tables_(txt);
    Logger.log(x.corp_name + ' ' + x.flr_nm + ' ' + x.rcept_no + ' 표 ' + tb.length + '개, 원문 ' + txt.length + '자');
    Logger.log('  결과: ' + JSON.stringify(parsePlan_(tb, txt)));
    tb.forEach(function (rows, i) {
      var head = rows.slice(0, 3).map(function (r) { return r.join(' | '); }).join(' // ');
      if (/거래|발행주식/.test(head)) Logger.log('  표' + i + ': ' + head.slice(0, 400));
    });
    if (!tb.length) Logger.log('  원문 앞부분: ' + txt.slice(0, 600));
  });
}

/** 편집기에서 실행해 네이버 자료를 읽을 수 있는지 확인합니다. 결과는 실행 로그에 나와요. */
function checkNaver() {
  Logger.log('앱 버전 ' + APP_VERSION);
  var pf = fetchProfile_('005930');
  Logger.log('기간 ' + pf.per.length + '개: ' + pf.per.join(', '));
  Logger.log('매출액: ' + pf.rev.join(', '));
  Logger.log('기업개요 ' + pf.sum.length + '줄: ' + pf.sum.join(' / ').slice(0, 300));
  Logger.log('메모: ' + pf.note);
  try {
    var w = UrlFetchApp.fetch('https://navercomp.wisereport.co.kr/v2/company/c1010001.aspx?cmp_cd=005930', { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.naver.com/' } });
    var html = w.getContentText('UTF-8'), i = html.indexOf('기업개요');
    Logger.log('와이즈리포트 응답 ' + w.getResponseCode() + ', 길이 ' + html.length + ', 기업개요 위치 ' + i);
    Logger.log('기업개요 뒤 원문: ' + (i >= 0 ? html.slice(i, i + 700) : html.slice(0, 300)).replace(/\s+/g, ' '));
  } catch (e) { Logger.log('와이즈리포트 오류: ' + e.message); }
}

/** 종목설명을 6시간 동안 빠른 캐시에 둡니다. 자동 갱신 때 미리 넣어 둡니다. */
function savePf_(code, m) {
  if (!m || !m.pf || !m.pf.per.length) return;
  try {
    CacheService.getScriptCache().put('pf7:' + code, JSON.stringify({ pf: m.pf, sector: m.sector || '', cap: m.cap || null, at: m.at || '' }), 21600);
  } catch (e) {}
}

function naverMobile_(code, out) {
  try {
    var r = UrlFetchApp.fetch('https://m.stock.naver.com/api/stock/' + code + '/integration', { muteHttpExceptions: true });
    var j = JSON.parse(r.getContentText('UTF-8'));
    (j.totalInfos || []).forEach(function (t) {
      if (t.code === 'marketValue' && !out.cap) out.cap = eokText_(t.value);
      if (t.code === 'lastClosePrice' && !out.price) out.price = Number(String(t.value).replace(/[^\d]/g, '')) || null;
    });
  } catch (e) {}
  return out;
}

/** "426조 3,170억" → 원 */
function eokText_(s) {
  s = String(s || '').replace(/,/g, '').replace(/\s+/g, '');
  var jo = s.match(/([\d.]+)조/), eok = s.match(/([\d.]+)억/);
  var v = (jo ? Number(jo[1]) * 1e12 : 0) + (eok ? Number(eok[1]) * 1e8 : 0);
  return v || null;
}

/* ===================== 1년 일별 종가 (네이버 금융) ===================== */

function priceReq_(code, since, ymd) {
  return { url: 'https://api.finance.naver.com/siseJson.naver?symbol=' + code + '&requestType=1&startTime=' + since + '&endTime=' + ymd + '&timeframe=day', muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0' } };
}

/** [["20251224", 시가, 고가, 저가, 종가, ...], ...] 모양의 응답 → [[날짜, 종가], ...] */
function parsePrice_(txt, since, ymd) {
  var out = [], re = /\[\s*["'](\d{8})["']\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/g, m;
  while ((m = re.exec(String(txt || '')))) {
    if (m[1] >= since && m[1] <= ymd) out.push([m[1], Number(m[5])]);
  }
  return out;
}

/** 예비 경로: <item data="날짜|시가|고가|저가|종가|거래량"/> */
function fchartPrice_(code, since, ymd) {
  try {
    var r = UrlFetchApp.fetch('https://fchart.stock.naver.com/sise.nhn?symbol=' + code + '&timeframe=day&count=600&requestType=0', { muteHttpExceptions: true });
    var txt = r.getContentText('EUC-KR'), out = [], re = /data="(\d{8})\|[^|]*\|[^|]*\|[^|]*\|([\d.]+)\|/g, m;
    while ((m = re.exec(txt))) { if (m[1] >= since && m[1] <= ymd) out.push([m[1], Number(m[2])]); }
    return out;
  } catch (e) { return []; }
}

/* ===================== 숫자·날짜 ===================== */

function num_(s) {
  s = String(s == null ? '' : s).trim();
  if (!s || s === '-') return null;
  var neg = /^[\-－△]|^\(.*\)$/.test(s);
  var t = s.replace(/[^\d.]/g, '');
  if (!t || !/\d/.test(t)) return null;
  var v = Number(t);
  if (isNaN(v)) return null;
  return neg ? -v : v;
}

/** "50억원", "1,234,000,000", "약 3조 2천억" → 원 */
function krw_(s) {
  s = String(s || '').replace(/,/g, '').replace(/\s+/g, '');
  var m = s.match(/[\d.]+/);
  if (!m) return null;
  if (/[조억만천]/.test(s)) {
    var v = 0, re = /([\d.]+)(조|억|천만|백만|만|천)?/g, mm;
    var unit = { '조': 1e12, '억': 1e8, '천만': 1e7, '백만': 1e6, '만': 1e4, '천': 1e3 };
    while ((mm = re.exec(s))) { if (mm[1]) v += Number(mm[1]) * (unit[mm[2]] || 1); }
    return v || null;
  }
  return Number(m[0]) || null;
}

function pad2_(n) { n = String(n); return n.length < 2 ? '0' + n : n; }
function norm_(s) { return String(s || '').replace(/\s+/g, '').replace(/[·ㆍ・]/g, 'ㆍ').replace(/ㆍ/g, ''); }
function ymd_(d) { return Utilities.formatDate(d, CFG.TZ, 'yyyyMMdd'); }
function cleanYmd_(s) { s = String(s || '').replace(/[^\d]/g, ''); return s.length === 8 ? s : ymd_(new Date()); }
function ymdShift_(ymd, days) {
  var d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  d.setUTCDate(d.getUTCDate() + days);
  return d.getUTCFullYear() + pad2_(d.getUTCMonth() + 1) + pad2_(d.getUTCDate());
}

/* ===================== 업종(KSIC) 대체 표기 ===================== */

function ksic_(code) {
  code = String(code || '');
  var K3 = { '261': '반도체', '262': '전자부품', '263': '컴퓨터·주변장치', '264': '통신·방송장비', '265': '영상·음향기기',
    '211': '기초 의약물질', '212': '의약품', '213': '의료용품', '201': '기초 화학물질', '204': '기타 화학제품', '282': '전지',
    '281': '전동기·발전기', '303': '자동차 부품', '292': '특수 목적용 기계', '582': '소프트웨어', '631': '정보서비스·포털',
    '715': '지주회사·경영컨설팅', '701': '자연과학 연구개발', '271': '의료용 기기', '241': '1차 철강' };
  var K2 = { '01': '농업', '02': '임업', '03': '어업', '05': '석탄·원유 광업', '06': '금속 광업', '07': '비금속광물 광업', '08': '광업 지원',
    '10': '식료품', '11': '음료', '12': '담배', '13': '섬유제품', '14': '의복', '15': '가죽·가방·신발', '16': '목재', '17': '펄프·종이',
    '18': '인쇄', '19': '석유정제', '20': '화학', '21': '의약품', '22': '고무·플라스틱', '23': '비금속 광물제품', '24': '1차 금속',
    '25': '금속가공', '26': '전자부품·통신장비', '27': '의료·정밀기기', '28': '전기장비', '29': '기계·장비', '30': '자동차',
    '31': '기타 운송장비', '32': '가구', '33': '기타 제조', '34': '기계 수리', '35': '전기·가스', '36': '수도', '37': '하수처리',
    '38': '폐기물·재생', '39': '환경 정화', '41': '종합 건설', '42': '전문 공사', '45': '자동차 판매', '46': '도매', '47': '소매',
    '49': '육상 운송', '50': '해운', '51': '항공 운송', '52': '창고·물류', '55': '숙박', '56': '음식점', '58': '출판·소프트웨어',
    '59': '영상·음악 제작', '60': '방송', '61': '통신', '62': 'IT 서비스', '63': '정보서비스', '64': '금융', '65': '보험',
    '66': '금융 서비스', '68': '부동산', '70': '연구개발', '71': '전문 서비스', '72': '엔지니어링', '73': '기타 과학기술 서비스',
    '74': '시설관리', '75': '사업지원 서비스', '76': '임대', '85': '교육', '86': '보건', '87': '사회복지', '90': '예술·여가',
    '91': '스포츠·오락', '94': '협회·단체', '95': '수리', '96': '개인 서비스' };
  return K3[code.slice(0, 3)] || K2[code.slice(0, 2)] || '';
}

/* ===================== 저장소(구글 시트) ===================== */

function getProp_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function getKey_() {
  var k = getProp_('DART_API_KEY');
  if (!k) throw new Error('먼저 OpenDART 인증키를 넣어 주세요.');
  return k;
}
function autoOn_() {
  return ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'scheduledRefresh'; });
}

function getSS_() {
  var id = getProp_('CACHE_SHEET_ID');
  if (id) { try { return SpreadsheetApp.openById(id); } catch (e) {} }
  var ss = SpreadsheetApp.create('DART 내부자 앱 저장소');
  PropertiesService.getScriptProperties().setProperty('CACHE_SHEET_ID', ss.getId());
  return ss;
}

/** 날짜별 캐시(시세·자사주·소유보고 목록)는 4일, 결과는 40일만 남깁니다. 하루 한 번 정리합니다. */
function pruneDaily_(today) {
  if (getProp_('LAST_PRUNE') === today) return;
  var ss = getSS_();
  [['corp', 4], ['result', 40], ['sched', 4]].forEach(function (cfg) {
    var sh = ss.getSheetByName(cfg[0]);
    if (!sh || !sh.getLastRow()) return;
    var lim = ymdShift_(today, -cfg[1]);
    var vals = sh.getRange(1, 1, sh.getLastRow(), 2).getValues();
    var keep = vals.filter(function (r) {
      var m = String(r[0]).match(/(\d{8})(#\d+)?$/);
      var k = String(r[0]);
      return k.indexOf('c:') === 0 || k.indexOf('yl:') === 0 || !m || m[1] >= lim;
    });
    if (keep.length === vals.length) return;
    sh.clearContents();
    if (keep.length) sh.getRange(1, 1, keep.length, 2).setNumberFormat('@').setValues(keep);
  });
  PropertiesService.getScriptProperties().setProperty('LAST_PRUNE', today);
}

var STORES_ = {};
function store_(name) {
  if (STORES_[name]) return STORES_[name];
  var ss = getSS_();
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  var n = sh.getLastRow();
  var vals = n ? sh.getRange(1, 1, n, 2).getValues() : [];
  var map = {}, row = {}, dirty = {};
  vals.forEach(function (r, i) { if (r[0] !== '') { map[String(r[0])] = r[1]; row[String(r[0])] = i + 1; } });
  var api = {
    get: function (k) {
      var v = map[k];
      if (v === undefined || v === '') return null;
      v = String(v);
      var pm = v.match(/^@@parts:(\d+)$/);
      if (pm) {
        var parts = [];
        for (var i = 1; i <= Number(pm[1]); i++) parts.push(String(map[k + '#' + i] || ''));
        v = parts.join('');
      }
      try { var o = JSON.parse(v); return name === 'docs' && k.slice(0, 2) === 'd:' && FIX[k.slice(2)] ? fixDoc_(k.slice(2), o) : o; } catch (e) { return null; }
    },
    set: function (k, o) {
      if (o && o.l0 && o.fx) { o = JSON.parse(JSON.stringify(o)); o.l = o.l0; delete o.l0; delete o.fx; } // 고른 값은 저장하지 않고 읽을 때만 덮어씁니다
      var s = JSON.stringify(o), SZ = 45000;
      if (s.length <= SZ && map[k] === s) return false;
      if (s.length > SZ) {
        var n = Math.ceil(s.length / SZ);
        for (var i = 1; i <= n; i++) { map[k + '#' + i] = s.slice((i - 1) * SZ, i * SZ); dirty[k + '#' + i] = 1; }
        s = '@@parts:' + n;
      }
      map[k] = s; dirty[k] = 1;
      return true;
    },
    flush: function () {
      var add = [];
      Object.keys(dirty).forEach(function (k) {
        if (row[k]) sh.getRange(row[k], 2).setValue(map[k]);
        else add.push([k, map[k]]);
      });
      if (add.length) {
        var start = sh.getLastRow() + 1;
        sh.getRange(start, 1, add.length, 2).setNumberFormat('@').setValues(add);
        add.forEach(function (a, i) { row[a[0]] = start + i; });
      }
      dirty = {};
    }
  };
  STORES_[name] = api;
  return api;
}
