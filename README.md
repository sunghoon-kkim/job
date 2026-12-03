# 개인 맞춤형 채용공고 수집 · AI 매칭 대시보드

사람인·잡코리아 검색 결과와 대기업 채용 포털을 하루 두 번(08:00, 18:00 KST) 자동으로 모으고,
AI(기본 **Gemini 2.5 Flash 무료 티어**, 선택적으로 Claude)가 내 이력(`config/profile.json`)과 대조해 **적합도 점수 · 3줄 요약 · 강점 매칭 · 주의 요건**을 붙여
GitHub Pages 대시보드에 보여줍니다. 서버·DB·로그인이 필요 없습니다.

```
GitHub Actions (하루 2회) ──▶ scripts/fetch_jobs.py ──▶ data/jobs.json 커밋 ──▶ GitHub Pages 배포
                                  │  수집: requests / Playwright
                                  └─ 분석: Gemini API (무료 티어) 또는 Claude API
브라우저: index.html + app.js ── fetch ──▶ data/jobs.json   (관심/지원/숨김은 localStorage)
```

## 폴더 구조

| 경로 | 설명 |
|---|---|
| `config/profile.json` | 내 이력·희망 직무·근무지·감점 규칙. AI 프롬프트에 그대로 들어감 |
| `config/targets.json` | 수집 대상 URL 목록. **여기만 고치면 대상 추가/삭제** |
| `scripts/fetch_jobs.py` | 수집 → 중복 제외 → 본문 수집 → AI 분석 → 저장 |
| `data/jobs.json` | 누적 데이터 (처음엔 샘플 8건, 첫 실제 실행 때 자동 삭제) |
| `index.html` `style.css` `app.js` | 대시보드 |
| `.github/workflows/daily_crawl.yml` | 정기 수집 + 커밋 + 배포 |
| `.github/workflows/pages.yml` | 화면 파일을 직접 고쳐 push했을 때 재배포 |

---

## 1. 배포하기 (처음 한 번, 약 10분)

1. **Gemini API 키 발급 (무료)**
   [aistudio.google.com/apikey](https://aistudio.google.com/apikey)에서 구글 계정으로 로그인 → **Create API key**.
   카드 등록은 필요 없습니다. 키는 다른 사람에게 보이지 않게 보관하세요.
2. **GitHub 저장소 만들기** → 이 폴더 전체를 올립니다.
   ```bash
   cd job-matcher
   git init && git add . && git commit -m "init"
   git branch -M main
   git remote add origin https://github.com/<내아이디>/job-matcher.git
   git push -u origin main
   ```
3. **시크릿 등록**: 저장소 *Settings → Secrets and variables → Actions → New repository secret*
   - `GEMINI_API_KEY` = 발급받은 키
4. **Pages 설정**: *Settings → Pages → Build and deployment → Source* 를 **GitHub Actions** 로 선택
5. **첫 실행**: *Actions* 탭 → `Daily job crawl` → **Run workflow**
   끝나면 `https://<내아이디>.github.io/job-matcher/` 에서 대시보드가 열립니다.

이후로는 매일 08:00 / 18:00에 자동 실행됩니다. (GitHub 크론은 혼잡 시 수십 분 늦게 돌 수 있습니다.)

### 선택 설정 (*Settings → Secrets and variables → Actions → Variables 탭*)

| 변수 | 기본값 | 설명 |
|---|---|---|
| `AI_PROVIDER` | (비움) | `gemini` / `claude` / `none`. 비우면 등록된 키를 보고 자동 선택(Gemini 우선) |
| `GEMINI_MODEL` | `gemini-2.5-flash` | 다른 Flash 모델로 바꿀 때. 무료 사용 가능 여부와 한도는 모델마다 다릅니다 |
| `GEMINI_MIN_INTERVAL_SEC` | `7` | 호출 사이 최소 간격(초). 무료 티어 분당 한도에 걸리면 늘리세요 |
| `MAX_ANALYZE_PER_RUN` | `20` | 한 번 실행할 때 분석할 최대 공고 수. 무료 일일 한도가 작으면 줄이세요 |
| `CLAUDE_MODEL`, `MONTHLY_BUDGET_USD` | `claude-haiku-5-5`, `3` | Claude를 쓸 때만 해당 |

---

## 2. 비용과 무료 한도

| 항목 | 비용 |
|---|---|
| GitHub 저장소 · Actions · Pages | 무료 (공개 저장소 기준) |
| Gemini API 무료 티어 | 0원. 단, **분당·일일 요청 수 한도**가 있음 |

- 무료 티어 한도(RPM/TPM/RPD)는 모델마다 다르고 구글이 수시로 바꿉니다. 현재 값은 [AI Studio](https://aistudio.google.com) 에서 확인하세요.
- 한도에 걸리면 스크립트가 분당 한도는 잠시 기다렸다 재시도하고, **일일 한도는 그날 분석을 멈춰서 남은 공고를 '분석 대기'로 두었다가 다음 실행 때 이어서 분석**합니다. 오류로 끝나지 않습니다.
- 한도가 작다면 `MAX_ANALYZE_PER_RUN`을 줄이고, `targets.json`의 `max_items`와 대상 수를 줄이세요(`ai_list` 대상도 호출 1회씩 씁니다).
- 대시보드 하단 **수집 상태 · AI 비용**과 Actions 실행 요약에 이번 실행·이번 달 AI 호출 횟수가 표시됩니다.
- ⚠️ 무료 티어에서는 보낸 내용이 구글의 서비스 개선에 쓰일 수 있다고 알려져 있습니다. 이력(`profile.json`)이 프롬프트로 전달되니, 민감한 내용은 빼거나 구글 약관을 확인하세요.
- Claude(유료)로 바꾸고 싶으면 `ANTHROPIC_API_KEY` 시크릿을 등록하고 변수 `AI_PROVIDER=claude`를 설정하세요. Haiku 5.5 기준 한 달 1~2천 원 수준입니다.
- 키를 하나도 등록하지 않으면 키워드 규칙으로 점수를 매기는 무료 모드(요약·강점·이미지 공고 분석은 약함)로 동작합니다.

---

## 3. 로컬에서 실행해 보기

```bash
python -m venv .venv && source .venv/bin/activate     # Windows: .venv\Scripts\activate
pip install -r scripts/requirements.txt
python -m playwright install chromium

export GEMINI_API_KEY=발급받은키                       # Windows: set GEMINI_API_KEY=...
python scripts/fetch_jobs.py --target 사람인 --dry-run   # 사람인만, 저장 없이 테스트
python scripts/fetch_jobs.py                           # 실제 실행

python -m http.server 8000                             # 대시보드: http://localhost:8000
```

| 옵션 | 설명 |
|---|---|
| `--no-ai` | AI 없이 규칙 기반 점수 (수집 동작 확인용) |
| `--target 문자열` | 이름에 해당 문자열이 들어간 대상만 실행 |
| `--reanalyze` | 진행 중인 공고 전부 재분석 (`profile.json`을 고친 뒤) |
| `--dry-run` | `jobs.json`에 저장하지 않음 |

> `index.html`을 더블클릭해서 열면 브라우저 보안 때문에 데이터를 못 읽습니다. 꼭 `http.server`로 여세요.

---

## 4. 수집 대상 추가·수정 (`config/targets.json`)

사이트 검색창에서 원하는 조건으로 검색한 뒤, **주소창 URL을 그대로 복사**해 `url`에 넣으면 됩니다.

```json
{
  "name": "사람인 · 안산 공조냉동",
  "source": "사람인",
  "enabled": true,
  "mode": "saramin",
  "render": "requests",
  "url": "https://www.saramin.co.kr/zf_user/search/recruit?searchword=공조냉동 안산&recruitPageCount=40&recruitSort=reg_dt"
}
```

| 필드 | 설명 |
|---|---|
| `mode` | `saramin`: 사람인 검색 결과 전용 파서 · `links`: 정규식으로 공고 링크만 찾는 범용 방식 · `ai_list`: 동적 채용 포털을 AI가 읽고 관련 공고만 추림 |
| `render` | `requests`(빠름) 또는 `playwright`(자바스크립트로 그려지는 페이지) |
| `link_regex` | `links` 모드에서 공고 상세 URL을 찾는 정규식. 첫 번째 괄호가 공고 ID |
| `canonical_url`, `detail_urls` | `{id}` 자리에 공고 ID가 들어감. 상세 본문을 읽을 주소들 |
| `keywords` | `ai_list` 모드에서 페이지에 이 단어가 하나도 없으면 AI 호출을 생략(비용 절약) |
| `location_must_include` | 목록에 근무지가 보일 때 이 지역이 없으면 제외 |
| `max_items` | 대상별 최대 수집 건수 (기본 30) |

**대상이 동작하는지 확인하기**: 대시보드 하단 *수집 상태* 표나 Actions 실행 요약에서
`공고를 찾지 못함`이 뜨면 사이트 구조가 바뀌었거나 URL이 잘못된 것입니다.
이 경우 `render`를 `playwright`로 바꾸거나, 해당 대상을 `"mode": "ai_list"`로 바꾸면 AI가 화면 텍스트에서 공고를 찾아 줍니다.

> 현대자동차·기아·삼성 포털 URL은 초기 예시입니다. 실제 채용 목록 페이지 주소로 한 번 확인해 주세요.

---

## 5. 매칭 기준 바꾸기 (`config/profile.json`)

- `core_competencies`, `desired_job_keywords`, `preferred_locations`를 고치면 다음 분석부터 반영됩니다.
- **`certifications_held`에 보유 자격증을 꼭 적어 주세요.** '필수 자격 미보유' 판정 정확도가 크게 올라갑니다.
- `exclusions`: 감점 규칙. AI가 해당한다고 판단하면 점수가 `max_score` 이하로 깎입니다.
- `shift_penalty`: 교대근무 공고 감점 (기본 5점)
- 기존 공고에도 새 기준을 적용하려면 *Actions → Run workflow* 에서 `reanalyze`를 체크해 실행하세요.

### 이력을 공개하고 싶지 않다면
무료 GitHub Pages는 **공개 저장소**에서만 쓸 수 있어서 `profile.json`도 공개됩니다.
- `profile.json` 내용 전체를 `PROFILE_JSON` 시크릿에 붙여 넣고, 저장소의 `profile.json`은 간단한 내용으로 바꿔 두면
  분석에는 시크릿 내용이 쓰입니다.
- 단, `jobs.json`의 '매칭 포인트' 문장에는 경력 내용이 일부 드러납니다. 대시보드는 검색엔진 노출을 막아 두었지만(`noindex`)
  주소를 아는 사람은 볼 수 있습니다. 완전히 비공개로 하려면 GitHub Pro(유료)로 비공개 저장소 Pages를 쓰거나,
  비공개 저장소에서 Actions만 돌리고(월 2,000분 무료, 이 작업은 월 200분 안팎) 대시보드는 로컬에서 여세요.

---

## 6. 동작 방식 상세

- **중복 제외**: 공고마다 `saramin:12345`, `jobkorea:6789` 같은 고유 ID를 만들어 이미 있으면 건너뜁니다.
  기업명+공고명이 같은 공고가 다른 사이트에도 있으면 하나로 합치고 카드에 `+1곳`으로 표시합니다.
- **이미지 공고**: 본문 텍스트가 거의 없으면 공고 이미지를 최대 3장(긴 이미지는 잘라서) AI에게 함께 보냅니다.
- **마감 처리**: 마감일이 지나면 `status: closed`가 되고 대시보드에서 기본으로 숨겨집니다('마감 공고 포함' 토글).
  마감 후 90일이 지나면 `jobs.json`에서 삭제됩니다(`RETENTION_DAYS`).
- **분석 실패·한도/예산 초과**: 해당 공고는 '분석 대기'로 남고 다음 실행 때 최대 3회까지 다시 시도합니다.
- **대시보드 상태**: 관심/지원완료/숨김은 브라우저 `localStorage`에 저장됩니다. 다른 기기로 옮길 때는
  하단 **상태 백업 → 상태 복원**을 쓰세요.

## 7. 주의사항

- 각 사이트의 이용약관과 `robots.txt`를 확인하고, 개인 용도로 하루 2회 정도의 낮은 빈도만 유지하세요
  (요청 간 1.5초 지연이 기본 설정되어 있습니다). 사람인은 공식 Open API도 제공하니 장기적으로는 그쪽이 안정적입니다.
- 채용 사이트는 화면 구조를 자주 바꿉니다. 수집이 0건이 되면 4번 항목의 확인 방법을 참고하세요.
- 공개 저장소에서 60일간 활동이 없으면 GitHub이 예약 실행을 멈춥니다. 자동 커밋이 계속되면 문제없지만,
  멈췄다면 Actions 탭에서 다시 활성화하세요.
