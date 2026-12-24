# DART 내부자 매수·증여 공시

그날 DART에 올라온 아래 공시 중 매수·증여가 있는 것을 모아, 금액·시가총액 대비 비율·업종·1년 내 자사주 취득 여부·1년/직전 1년 내부자 매수+증여 합계와 함께 보여 줍니다.

- 주식등의대량보유상황보고서
- 임원ㆍ주요주주특정증권등소유상황보고서
- 임원ㆍ주요주주 특정증권등 거래계획보고서
- 최대주주등소유주식변동신고서

## 동작 방식

- GitHub Actions(`.github/workflows/update.yml`)가 한국 시간 평일 7~22시에 15분마다 DART와 네이버 금융을 읽어 결과를 GitHub Pages에 올립니다.
- 읽기 로직은 `app/Code.gs` 하나이고, `runner/`가 이를 Node에서 실행합니다(Apps Script 웹 앱으로도 그대로 쓸 수 있어요).
- 읽은 원문 해석 결과는 Actions 캐시(`store/`)에 남겨 다음 실행 때 이어 씁니다.

## 처음 설정

1. 저장소 **Settings → Secrets and variables → Actions → New repository secret**: 이름 `DART_API_KEY`, 값은 OpenDART 인증키.
2. **Settings → Pages → Build and deployment → Source**를 **GitHub Actions**로.
3. **Actions → DART 갱신 → Run workflow**로 한 번 실행.

페이지 주소: `https://<계정>.github.io/<저장소>/`

데이터: 금융감독원 OpenDART, 네이버 금융. 투자 판단 전에 원문을 꼭 확인하세요.
