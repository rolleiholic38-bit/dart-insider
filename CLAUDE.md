# 작업 노트 (다음 대화의 Claude가 먼저 읽을 것)

이용석 님이 쓰는 "DART 내부자 매수·증여 공시" 앱. 휴대폰(안드로이드)에서 보고, 다른 사람과 주소로 공유하려고 GitHub Pages로 옮김(2026-12-24).

## 사용자가 원하는 것 (사용자 요청 그대로 정리)
- 당일 DART 공시 중 매수·증여가 있는 것 목록. 대상 4종:
  주식등의대량보유상황보고서, 임원ㆍ주요주주특정증권등소유상황보고서, 임원ㆍ주요주주 특정증권등 거래계획보고서, 최대주주등소유주식변동신고서(거래소공시). 공개매수·의결권대리행사권유는 제외.
- 카드 오른쪽: 금액(+거래계획은 현재가 추정 "(추정)"), 당일 시총과 기준 시각, 시총 대비 %, 업종, 1년 내 자사주 취득결정/신탁계약 체결결정 여부, 1년 내부자 매수+증여 합계, 한 칸 띄고 직전 1년(1~2년 전) 합계, 차입금으로 취득했으면 빨간 "(차입금 n억)"와 차입처.
- 거래계획 카드: 거래방법, 수량, 거래규모(발행주식 대비 %), 기간, 목적, 수증자/증여자.
- 버튼: 상세 일정(2년 주가 선 그래프 + 그 아래 같은 날짜축의 월별 세로 막대 + 날짜별 표), 원문(DART), 종목설명(네이버 증권 기업개요 + 연간·분기 매출액·영업이익).
- "원문 실패 n건 보기"를 누르면 실패한 공시 목록과 링크.
- 사용자는 짧고 빠른 화면을 원함. 느리면 바로 불만. 설치/배포 단계는 아주 구체적으로 안내해야 함(버튼 이름, 위치).

## 구조
- `app/Code.gs`: 읽기·해석 로직 전부(Apps Script 문법). 버전 `APP_VERSION`.
- `app/Index.html`: 화면. `window.STATIC_SITE`면 `data/*.json`만 읽음(GitHub Pages), 아니면 Apps Script 웹앱.
- `runner/shim.mjs`: UrlFetchApp·Utilities(unzip, formatDate)·SpreadsheetApp(→ store/sheets.json)·CacheService(→ store/cache.json) 흉내.
- `runner/run.mjs`: Code.gs의 `refresh()`를 남은 일이 없을 때까지 반복 → `site/`에 index.html과 `data/index.json`, `data/r/YYYYMMDD.json`, `data/sched/<corp_code>_<ymd>.json`, `data/pf/<종목코드>.json` 생성.
- `.github/workflows/update.yml`: 한국 시간 평일 7~22시 15분마다 실행, `store/`는 actions/cache로 이어 씀, Pages로 배포. 비밀값 `DART_API_KEY`.

## 데이터 출처·해석 요점
- OpenDART: list.json(D, I 유형), document.xml(zip 원문), company.json, elestock.json(직위), list.json B유형(자사주).
- 원문 표 해석: 변동사유 칸 + "변동전 ± 증감 = 변동후" 세 수 찾기(머리행의 증감/변동후 순서로 판단). 거래계획은 "(2) 거래수량 및 거래금액" 표(왼쪽 칸 rowspan, 오른쪽 맞춤), "라. 거래규모 판단"의 발행주식 총수/거래 수/비율. 대량보유는 "취득자금등의 조성내역"(자기자금·차입금·기타·계)과 차입처.
- 중복 제거: 사람·날짜·수량이 같은 매수는 공시마다 센 개수 중 최대, 증여는 날짜·수량으로 주는 쪽/받는 쪽 한 건.
- 네이버: finance.naver.com/item/main.naver(EUC-KR, 시총·현재가·업종), api.finance.naver.com/siseJson.naver(일별 종가), m.stock.naver.com/api/stock/<코드>/finance/annual|quarter(실적), navercomp.wisereport.co.kr c1010001(기업개요, li.dot_cmp).
- 해석 버전(PV, PV_PLAN, PV_BIG)을 올리면 그 종류 원문을 다시 읽음.

## 실제 확인된 것
- 아세아 거래계획(2026-12-24, 이병무 증여 16만주 7.77%, 이훈범·이인범 수증 각 3만주) 원문 구조를 checkPlan 로그로 확인하고 맞춤.
- 삼성전자 기업개요·실적을 checkNaver 로그로 확인.

## 예전 Apps Script 판
- 사용자 구글 계정의 Apps Script 프로젝트(이름 "제목 없는 프로젝트", 9:10 수정분)에 v12까지 배포돼 있음. GitHub 판이 자리 잡으면 그쪽 트리거는 꺼도 됨.

## 종목검색 (12-24 v13, GitHub 판에만)
- 헤더 날짜 옆 `종목검색` 칸 → `data/s/list.json`에서 이름·코드로 찾고, 고르면 `data/s/종목코드.json`으로 3년 주가 + 월별 매수·매도·증여 막대 + 거래 표(차입금은 빨간 글씨)를 보여 줌.
- 자료는 `runner/search.mjs`가 모음: DART 고유번호표(7일마다) + 네이버 시가총액 순위(하루 1번)로 종목 목록, 주가는 네이버 siseJson(16시 이후 하루 1번 갱신), 내부자 공시는 회사별 3년 목록(`yearList_`) + 원문을 시가총액 큰 순으로.
- OpenDART 하루 요청 수는 shim의 `dartUsed()`(store/quota.json)로 세고, 17,000건(DART_DAILY_LIMIT)에서 멈춤. 다 읽은 회사는 `L:날짜` 목록과 하루 1번 지난 날짜 목록 훑기로 새 공시만 더함.
- 평일 7~22시는 검색 자료에 8분, 그 밖(매시 40분 실행)은 40분까지 씀. 워크플로 제한 60분.
- parseOwn_은 이제 매도(`S`) 줄도 담음(`s:1` 표시). 기존 카드·상세 일정은 `events_(…, withSell=false)`라 매도를 안 셈.
- 저장: store/search/{meta.json, co/고유번호.json, px/종목코드.json, out/종목코드.json}.

## 12-25 v18 추가
- 상세 일정·종목검색: 자사주 취득결정·신탁계약(노란색, 원문의 취득예정금액/계약금액 `parseTr_`), 아직 안 끝난 거래계획은 계획 기간 위 빈 박스 + 표 위 "예정된 거래계획". 카드 자사주 목록은 `t2:`(2년) 중 1년만.
- 카드: 같은 회사 보고자 2명 이상이면 한 카드(군집매수/증여 n명), 같은 사유 거래는 첫날~끝날·합계·평균단가·금액 한 줄(`sumLines`). 시총 대비 크게, 네이버 기준 시각은 오른쪽 칸 왼쪽 위.
- 종목설명(`pf7:` 캐시): 와이즈리포트 cF1001(encparam)로 26~28년(E) 매출·영업이익과 연도별 PER·PBR, 네이버 메인 `_per/_pbr` 현재값, 리포트는 `m.stock.naver.com/api/research/stock/{코드}`(최근 6개, endUrl 링크). 옛 finance.naver.com/research 목록은 새 화면이라 못 읽음.
- 텔레그램 "소중한 추억"은 읽을 방법이 없음. 원하면 봇에 전달하는 방식만 가능.
- 수동 실행 입력: search_min(검색 자료 모으기 분), ymd(다시 만들 날짜). runner/priority.txt에 종목코드를 넣으면 검색 자료를 먼저 읽음.

## 12-25 v26
- 헤더 날짜 칸: 네이티브 `<input type=date>` 글자는 투명하게 두고 그 위에 `#dayL` 겹침 글자로 "2026. 12. 22. (화)"처럼 요일까지 보여 줌(`dayLbl()`, load·input 때 갱신).
