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
