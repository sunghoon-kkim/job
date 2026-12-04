# 개인 맞춤형 채용공고 자동 수집 · AI 매칭 대시보드

채용공고를 자동으로 모아 **Gemini 3.5 Flash-Lite**가 내 이력과 비교해 추천 등급·적합도 점수·3줄 요약을 매기고,
GitHub Pages 대시보드에서 확인·관리하는 1인용 도구입니다.
즉시 제외 조건과 감점 조건은 코드를 고치지 않고 **대시보드의 ⚙ 조건 설정**이나 **Config 시트**에서 바꿉니다.

```
 ┌──────────── GitHub Pages ────────────┐        ┌──────── Google Apps Script 웹앱 ────────┐
 │ index.html / app.js / style.css      │  GET   │ doGet  → Jobs + Config JSON              │
 │ config.js (API_URL)                  │ ─────▶ │ doPost → 상태 변경 / 설정 저장 /         │
 │  · 요약 카드 · 등급 탭 · 정렬/필터    │  POST  │          공고 수신(ingest) / 재분석      │
 │  · 조건 설정 모달                     │ ◀───── │                                          │
 └──────────────────────────────────────┘        │ runDailyJobPipeline (매일 08·18시)       │
                                                 │  ① 수집 방식=gas 대상 수집 → Raw 대기열   │
 ┌──── GitHub Actions / 로컬 PC ────┐  ingest   │  ② Raw 대기열 → Gemini 분석 → Jobs 저장   │
 │ scripts/collector.py              │ ───────▶ │ processQueue (매시간 + 수신 직후 예약)    │
 │  수집 방식=python / browser 대상   │          └───────────────┬──────────────────────────┘
 │  (requests / Playwright 렌더링)    │                          ▼
 └───────────────────────────────────┘           Google Sheets: Jobs · Config · Raw · Log
```

## 파일 구성

| 경로 | 역할 |
|---|---|
| `backend/Code.gs` | Apps Script 백엔드 (시트 DB, doGet/doPost, 파이프라인, Gemini 분석, 트리거) |
| `backend/Collectors.gs` | Apps Script 사이트별 수집 모듈 (사람인 · 잡코리아 · 삼성 · 일반) |
| `backend/Monitor.gs` | 수집 상태 감시(목록 0건 연속 경고) + 메일 알림 |
| `backend/appsscript.json` | Apps Script 매니페스트 (시간대·권한·웹앱 설정) |
| `index.html`, `style.css`, `app.js` | 대시보드 (정적 사이트) |
| `config.js` | **웹앱 URL을 붙여넣는 곳** |
| `scripts/collector.py` | 하이브리드 수집기 실행기 (Config 읽기 → 모듈 실행 → doPost 전송) |
| `scripts/collectors/` | Python 사이트별 수집 모듈 (`saramin` · `jobkorea` · `hyundai_kia` · `samsung` · `generic`) |
| `.github/workflows/collect.yml` | 수집기 자동 실행 (매일 07:40·17:40 KST) |

## 설정 순서

### 1. Google Sheets + Apps Script

1. 새 Google 스프레드시트를 만들고 **확장 프로그램 ▸ Apps Script**를 엽니다.
2. `Code.gs` 내용을 `backend/Code.gs`로 바꾸고, **파일 ＋ ▸ 스크립트**로 `Collectors`, `Monitor`를 추가해 `backend/Collectors.gs`, `backend/Monitor.gs` 내용을 붙여넣습니다.
3. **프로젝트 설정(⚙)** ▸ "편집기에서 appsscript.json 매니페스트 파일 표시"를 켜고, `appsscript.json`을 `backend/appsscript.json` 내용으로 바꿉니다.
4. **프로젝트 설정 ▸ 스크립트 속성**에 추가합니다.
   - `GEMINI_API_KEY`: [Google AI Studio](https://aistudio.google.com/apikey)에서 받은 키 (필수)
   - `API_TOKEN`: 아무 긴 임의 문자열 (권장). 없으면 웹앱 URL만 알면 누구나 읽고 쓸 수 있습니다.
5. 편집기에서 `setup` 함수를 선택해 **실행**하고 권한을 승인합니다.
   시트 4개(Jobs, Config, Raw, Log)와 기본 조건, 트리거가 만들어집니다.
6. (확인) `testGeminiOnce`를 실행하면 실행 로그에서 Gemini 응답과 점수 계산 결과를 볼 수 있습니다.
7. **배포 ▸ 새 배포 ▸ 유형: 웹 앱**, 실행 사용자 **나**, 액세스 권한 **모든 사용자**로 배포하고 **웹앱 URL**을 복사합니다.

> 코드를 고친 뒤에는 **배포 관리 ▸ 수정(연필) ▸ 버전: 새 버전**으로 다시 배포해야 같은 URL에 반영됩니다.

### 2. 대시보드 (GitHub Pages)

1. `config.js`의 `API_URL: ''` 따옴표 안에 웹앱 URL을 붙여넣고 커밋합니다.
2. 저장소 **Settings ▸ Pages**에서 Source를 `Deploy from a branch`, `main` / `/ (root)`로 지정합니다.
3. 대시보드를 열고 **⚙ 조건 설정 ▸ 연결** 탭에서 `API_TOKEN` 값을 한 번 입력합니다 (브라우저에만 저장).

`API_URL`이 비어 있으면 샘플 데이터로 동작하는 **데모 모드**로 열립니다.

### 3. 하이브리드 수집기 (선택)

저장소 **Settings ▸ Secrets and variables ▸ Actions**에 `APPS_SCRIPT_URL`, `APPS_SCRIPT_TOKEN`을 등록하면
`collect.yml`이 매일 실행됩니다. Actions 탭에서 수동 실행도 됩니다. 로컬에서는:

```bash
pip install -r scripts/requirements.txt && python -m playwright install chromium
export APPS_SCRIPT_URL="https://script.google.com/macros/s/…/exec"
export APPS_SCRIPT_TOKEN="…"
python scripts/collector.py --dry-run        # 보내지 않고 결과 확인
python scripts/collector.py --target 기아

# Apps Script 없이 모듈만 시험 (URL 하나를 수집해 화면에 출력)
python scripts/collector.py --try-url https://talent.hyundai.com/apply/applyList.hc --keywords "설비, 공무" --limit 3
```

## 조건 설정 방법

대시보드 **⚙ 조건 설정** 또는 **Config 시트**에서 바꿉니다. 둘은 같은 데이터입니다.

| 구분 | 의미 | 예 |
|---|---|---|
| 설정 | 프로필 요약, 자격증, 희망 키워드·지역, 등급 기준 점수, 모델 | `strong_threshold = 80` |
| 제외 | **즉시 제외 조건**: 해당하면 `제외됨` 등급 | 경력 7년 이상 필수, 환경기사 필수, 차량 정비직, 마감된 공고 |
| 감점 | **감점 조건**: 점수에서 차감 + 경고 배지 | 교대근무 -15, 희망 근무지 외 -20, 제약/바이오 수평 이동 -15 |
| 타깃 | 수집할 목록 페이지 URL과 수집 방식 | `gas` / `python` / `browser` |

`사용` 체크를 끄면 그 조건은 프롬프트에서 빠집니다. 바꾼 조건은 **다음 분석부터** 적용되며,
저장할 때 "현재 공고를 새 조건으로 다시 분석"을 켜면 기존 공고도 다시 채점합니다 (본문은 Raw 시트에 저장돼 있어 다시 수집하지 않습니다).

### 등급과 점수 계산

AI는 판정만 하고, 점수와 등급은 `Code.gs`의 `buildJobRecord_()`가 설정값으로 계산합니다.

1. Gemini가 **기본 적합도**(0~100, 감점 전)와 해당하는 제외·감점 조건 ID, 근거 문구를 JSON으로 돌려줍니다.
2. 최종 점수 = 기본 적합도 − 해당 감점 조건 점수 합 (0~100으로 자름)
3. 등급
   - 제외 조건 해당, 또는 최종 점수 < `min_score` → **제외됨**
   - 최종 점수 ≥ `strong_threshold` → **강력 추천**
   - 감점 조건 해당 → **조건부/감점**
   - 최종 점수 ≥ `review_threshold` → **검토 추천**
   - 그 밖 → **조건부/감점**

`감점/주의사유` 열은 `[제외] …`, `[-15] …`, `[주의] …` 형식의 줄로 저장되고, 대시보드는 이것을 배지로 보여 줍니다.

## 수집 대상과 사이트 모듈

초기 수집 대상은 **4개 모듈 · 5개 URL**입니다. Apps Script 6분 한도와 Gemini 무료 한도에 맞추려고,
목록 단계에서 **키워드 · 제목 제외어로 먼저 거른 뒤** 새 공고만 상세 수집 → AI 분석합니다.

| 대상 | 파서 | 수집 방식 | 동작 |
|---|---|---|---|
| 사람인 | `saramin` | gas | 내가 넣은 **검색 결과 URL**의 목록 → `view-detail` 본문 |
| 잡코리아 | `jobkorea` | python | 내가 넣은 **검색 결과 URL**의 목록 → 상세 + 상세요강 iframe |
| 현대자동차 · 기아 | `hyundai_kia` | browser | 목록 페이지를 브라우저로 열어 NetFunnel 대기열·세션 통과 → 페이지 안에서 채용 **JSON API** 호출 → 상세 페이지 렌더링 |
| 삼성채용 | `samsung` | gas | `list.data`(목록) + `detail.data`(**JSON**: 직무별 업무·자격·우대·근무형태). 브라우저 불필요 |

- 사람인·잡코리아는 검색 URL이 곧 필터입니다. 사이트에서 원하는 조건으로 검색한 뒤 주소창 URL을 그대로 넣으세요.
- 현대차·기아·삼성은 전 직군이 섞여 있어 **대상별 키워드**(기본: 설비, 보전, 생산기술, 플랜트, 공무, 유틸리티, 동력, 공조, 수처리, 인프라, Facility, 시설, 에너지, EHS, 안전관리)가 제목·직무에 들어간 공고만 수집합니다.
- **제목 사전 제외어**(내 프로필 탭)에 걸린 공고(예: 아르바이트, 사무보조)는 AI 호출 없이 건너뜁니다.
- 현대차·기아·삼성은 HTML 대신 사이트가 쓰는 JSON API를 읽으므로 화면 디자인이 바뀌어도 잘 깨지지 않습니다. API 주소가 바뀌면 해당 모듈 파일 하나만 고치면 됩니다.

### 수집 방식

| 방식 | 실행 위치 | 맞는 사이트 |
|---|---|---|
| `gas` | Apps Script `UrlFetchApp` | 서버가 HTML/JSON을 바로 주는 곳 (사람인, 삼성) |
| `python` | collector.py + requests | Apps Script 요청을 막는 곳 |
| `browser` | collector.py + Playwright | JS 렌더링·대기열·세션이 필요한 곳 (현대차·기아) |

`gas`로 수집이 안 되면(Log 시트에 `HTTP 403` 등) 그 대상을 `python`으로 바꾸세요. 조건 설정 화면은 파서가 지원하지 않는 방식을 고르면 경고를 띄웁니다.

### 다른 기업 채용관 추가 · 교체

1. **구조가 단순한 사이트**: 대시보드 수집 대상에 URL만 추가하고 파서를 `일반 (키워드 링크)`로 두면, 키워드가 들어간 링크를 공고로 수집합니다.
2. **전용 모듈 만들기** (정확도가 필요할 때):
   - 브라우저 개발자도구 ▸ Network(Fetch/XHR) 탭에서 공고 목록·상세를 주는 요청을 찾습니다. 대부분 JSON API가 있습니다.
   - Python: `scripts/collectors/`에 파일을 만들고 `Collector`를 상속해 `list()`/`detail()` 구현 → `collectors/__init__.py`의 `REGISTRY`에 등록. `samsung.py`(requests + JSON), `hyundai_kia.py`(브라우저 + JSON)를 본보기로 쓰세요.
   - Apps Script로도 돌리려면 `Collectors.gs`의 `COLLECTORS`에 같은 이름으로 등록 (파일 안에 템플릿이 있습니다).
   - `python scripts/collector.py --try-url <URL> --parser <이름>`으로 Apps Script 없이 바로 시험할 수 있습니다.

## 실행 시간표 (한국 시간)

| 시각 | 실행 | 내용 |
|---|---|---|
| 07:40 · 17:40 | GitHub Actions `collect.yml` | 잡코리아 · 현대차 · 기아 수집 → Apps Script로 전송 (GitHub 예약 실행은 수 분~수십 분 늦을 수 있음) |
| 08:00 · 18:00 | Apps Script `runDailyJobPipeline` | 사람인 · 삼성 수집 + 대기열 AI 분석 |
| 매시간 | Apps Script `processQueue` | 남은 대기열 분석 |
| 09:00 · 19:00 | Apps Script `sendDailyDigest` | 새 추천 공고 · 수집 경고 메일 |

수집은 실행할 때마다 검색 결과 URL을 새로 열어 그 시점의 공고를 읽습니다. 사람인(`recruitSort=reg_dt`)과 잡코리아(`ord=RegDtDesc`) 기본 URL은 **최신 등록순**이라 최근 공고부터 봅니다.
시간을 바꾸려면 `Code.gs`의 `setup()` 트리거(`atHour`)와 `collect.yml`의 `cron`(UTC 기준, KST−9시간)을 고친 뒤 `setup()`을 다시 실행하세요.

## '지금 수집' 버튼으로 GitHub 수집기까지 실행 (선택)

사람인·잡코리아·현대차·기아는 GitHub Actions 수집기가 수집합니다. 아래를 한 번 설정하면 대시보드의 ▶ 지금 수집 버튼이 GitHub 수집기도 함께 실행하고, 진행 상황(대기 → 수집 중 → 분석 → 완료)을 같은 진행창에 보여 줍니다. 설정하지 않으면 버튼은 Apps Script 대상(삼성 등)만 수집합니다.

1. GitHub ▸ 프로필 사진 ▸ **Settings ▸ Developer settings ▸ Personal access tokens ▸ Fine-grained tokens ▸ Generate new token**
   - Token name: `job-collector` · Expiration: 원하는 기간 (만료되면 새로 만들어 바꿔 넣기)
   - Repository access: **Only select repositories** ▸ 이 저장소
   - Permissions ▸ Repository permissions ▸ **Actions: Read and write** (나머지는 그대로)
2. 만들어진 토큰(`github_pat_…`)을 Apps Script ▸ 프로젝트 설정 ▸ 스크립트 속성에 `GH_TOKEN`으로 추가
   - 저장소가 `sunghoon-kkim/job`이 아니면 `GH_REPO`(예: `내아이디/저장소`)도 추가
3. 저장만 하면 됩니다 (재배포 불필요).

## 알림 · 품질 기능

| 기능 | 동작 | 설정 (⚙ 조건 설정 ▸ 알림·운영) |
|---|---|---|
| **메일 알림** | 매일 09·19시, 새 `강력 추천` 공고와 수집 경고를 메일로 보냅니다. 보낼 내용이 없으면 보내지 않고, 한 번 보낸 공고는 다시 보내지 않습니다. 발송은 Apps Script를 소유한 Google 계정에서 하며 받는 주소는 한메일 등 어디든 됩니다. | `notify_email`, `notify_grades`, `dashboard_url` · [테스트 메일 보내기] |
| **수집 0건 감시** | 사이트 구조가 바뀌면 수집기는 오류 없이 0건을 돌려줍니다. 대상별 '목록 건수(필터 전)'를 기록해 0건·실패가 연속되면 대시보드 상단과 메일로 경고합니다. 키워드 필터 통과 0건은 정상으로 봅니다. | `health_zero_runs` (기본 3회) |
| **이미지 공고 분석** | 본문 글자가 400자 미만이고 본문에 이미지가 있으면, 큰 이미지 최대 3장을 Gemini에 함께 보내 이미지 속 글자로 분석합니다. 로고·아이콘·워터마크·15KB 미만 이미지는 뺍니다. | — |
| **사이트 간 중복 묶기** | 기업명(㈜·(주) 등 제거)이 같고 공고명이 거의 같으면(머리표 `[코스피 상장사]` 등 제거 후 유사도 0.75 이상) 하나로 묶어 '다른 사이트에도 게시' 링크로 보여 줍니다. 목록에 기업명이 있으면 AI 호출 전에, 없으면 분석 직후에 확인합니다. | — |
| **진행 표시** | ▶ 지금 수집을 누르면 상단에 '시작 대기 → 수집 중 (1/2) → AI 분석 중 6/22 → 완료' 진행 막대가 나타나고, 끝나면 목록을 자동으로 새로고침합니다. 정기 실행·수집기 수신분도 같은 곳에 표시되고, 마지막 실행 결과는 제목 옆에 남습니다. | — |
| **묶음 분석** | 공고 여러 건을 한 번의 Gemini 호출로 분석해 일일 호출 수를 줄입니다. 이미지 공고와 재시도 공고는 1건씩 분석하고, 묶음 결과에서 빠진 공고는 다음 실행에서 단독 분석합니다. | `batch_size` (기본 3, 1이면 끔) |

> 저장소가 공개라면 `Code.gs` 기본값에 들어 있는 알림 메일 주소도 공개됩니다. 숨기려면 `SETTING_DEFS`의 `notify_email` 기본값을 비우고, 주소는 대시보드나 Config 시트에서만 입력하세요.

## 운영 참고

- **Gemini 무료 티어 한도**: 호출 사이에 4초씩 쉽니다 (`GEMINI_MIN_INTERVAL_MS`로 조절). 한 번 실행에 약 4.5분까지 분석하고, 남은 공고는 1분 뒤 이어서 처리합니다.
- **실패한 분석**은 최대 3번까지 다시 시도합니다. 원인은 Raw 시트 `메모` 열과 Log 시트에서 볼 수 있습니다.
- **중복 판정**은 URL 기준입니다 (추적 파라미터·끝 슬래시 제거 후 비교). Python과 Apps Script가 같은 규칙을 씁니다.
- 웹앱 URL은 공개 저장소의 `config.js`에 들어가므로, 내 이력과 지원 현황을 보호하려면 `API_TOKEN`을 꼭 설정하세요.
