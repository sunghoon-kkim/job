/**
 * ============================================================================
 *  개인 맞춤형 채용공고 자동 수집 · AI 매칭 대시보드 — 백엔드 (Google Apps Script)
 * ============================================================================
 *
 *  시트 구성 (setup() 실행 시 자동 생성)
 *    Jobs   : AI 분석이 끝난 공고 목록 (대시보드에 표시)
 *    Config : 내 프로필 · 희망 키워드/지역 · 즉시 제외 조건 · 감점 조건 · 수집 대상 URL
 *    Raw    : 수집한 원문 대기열 (Apps Script 수집 + Python 수집기 수신분). 분석 상태 관리
 *    Log    : 실행 기록
 *
 *  스크립트 속성 (프로젝트 설정 ▸ 스크립트 속성)
 *    GEMINI_API_KEY   (필수) Google AI Studio API 키
 *    API_TOKEN        (권장) 대시보드·수집기가 보내야 하는 비밀 토큰. 비워 두면 인증 없이 동작
 *    GEMINI_MIN_INTERVAL_MS  (선택) Gemini 호출 간 최소 간격, 기본 4000 (무료 티어 분당 한도 대비)
 *
 *  파일
 *    Code.gs        API · 시트 · 파이프라인 · Gemini 분석
 *    Collectors.gs  사이트별 수집 모듈 (사람인 · 잡코리아 · 삼성 · 현대차/기아 · 일반)
 *
 *  진입점
 *    setup()               최초 1회: 시트·기본 설정·트리거 생성
 *    runDailyJobPipeline() 시간 트리거: 수집 대상(방식=gas) 수집 → 대기열 AI 분석 → Jobs 저장
 *    processQueue()        시간 트리거: Python 수집기가 보낸 대기열만 분석
 *    doGet(e)              공고 목록 + 설정 JSON 반환
 *    doPost(e)             상태 변경 / 설정 저장 / 공고 수신(ingest) / 재분석 / 즉시 실행
 */

// ─── 상수 ────────────────────────────────────────────────────────────────────
const SHEET_JOBS = 'Jobs';
const SHEET_CONFIG = 'Config';
const SHEET_RAW = 'Raw';
const SHEET_LOG = 'Log';
const SHEET_COMPANY = 'Company';
const COMPANY_HEADERS = ['기업명', '사원수', '기업구분', '확인일'];

const JOB_HEADERS = ['공고ID', '수집일', '기업명', '공고명', '근무지', '근무형태', '마감일', '추천등급',
  '적합도점수', 'AI요약', '매칭포인트', '감점/주의사유', '원본URL', '사용자상태', '출처', '분석일', '중복출처',
  '예상연봉', '요구경력', '교대여부', '메모'];
const JOB_KEYS = ['id', 'collectedAt', 'company', 'title', 'location', 'workType', 'deadline', 'grade',
  'score', 'summary', 'matchPoints', 'cautions', 'url', 'status', 'source', 'analyzedAt', 'duplicates',
  'salary', 'career', 'shift', 'memo'];
const COL_STATUS = 14; // Jobs '사용자상태' 열 (1부터)
const COL_DUPS = 17;   // Jobs '중복출처' 열: 같은 공고가 다른 사이트에도 있을 때 '출처|URL' 줄 목록
const COL_EXTRA = 18;  // Jobs '예상연봉'부터 3열 (나중에 추가한 항목)
const COL_MEMO = 21;   // Jobs '메모' 열: 대시보드에서 적는 내 메모 (재분석해도 유지)
const MAX_MEMO_CHARS = 1000;

const RAW_HEADERS = ['원본URL', '수집일', '출처', '기업명', '공고명', '근무지', '근무형태', '마감일',
  '본문', '분석상태', '시도횟수', '메모', '이미지'];
const CONFIG_HEADERS = ['구분', 'ID', '내용', '값', '점수', '사용', '수집방식', '파서', '키워드'];

const GRADE = { STRONG: '강력 추천', REVIEW: '검토 추천', COND: '조건부/감점', EXCLUDED: '제외됨' };
const STATUSES = ['미확인', '관심', '지원완료', '숨김'];
const RUNNERS = ['gas', 'python', 'browser'];

const MAX_RUN_MS = 4.5 * 60 * 1000;   // Apps Script 6분 한도 대비 안전 여유
const MAX_BODY_CHARS = 20000;          // Raw 시트에 저장할 본문 최대 길이
const MAX_PROMPT_BODY = 12000;         // Gemini에 넘길 본문 최대 길이 (단독 분석)
const MAX_BATCH_BODY = 7000;           // 묶음 분석 시 공고당 본문 최대 길이
const IMAGE_TEXT_THRESHOLD = 400;      // 본문 글자가 이보다 적고 이미지가 있으면 '이미지 공고'로 보고 이미지 첨부
const MAX_IMAGES = 3;
const MAX_ATTEMPTS = 3;
const ONCE_GRACE_MS = 3 * 60 * 1000;      // 1회성 예약이 이만큼 늦어지면 다시 만든다
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SETTING_DEFS = [
  // [키, 표시 이름, 기본값, 그룹(profile = '내 프로필' 탭, ops = '알림·운영' 탭)]
  ['profile_summary', '내 프로필 요약', '(여기에 입력: 총 경력, 담당 직무, 다뤄 본 설비·업무)', 'profile'],
  ['certifications', '자격증 (보유 / 미보유)', '보유: (여기에 입력)\n미보유: (여기에 입력)', 'profile'],
  ['keywords', '희망 직무 키워드 (쉼표 구분)', '공무, 유틸리티, Utility, 설비보전, 설비기술, 플랜트, 동력, 수처리, 공조냉동', 'profile'],
  ['regions', '희망 근무지 (쉼표 구분)', '화성, 평택, 수원, 안산, 오산, 천안, 아산', 'profile'],
  ['title_exclude', '제목 사전 제외어 (AI 분석 없이 건너뜀, 쉼표 구분)', '아르바이트, 사무보조, 간호사, 고객응대, 수납, 텔레마케팅', 'profile'],
  ['blocked_companies', '차단한 회사 (한 줄에 하나, AI 분석 없이 건너뜀)', '', 'profile'],
  ['strong_threshold', '강력 추천 기준 점수', '80', 'profile'],
  ['review_threshold', '검토 추천 기준 점수', '60', 'profile'],
  ['min_score', '이 점수 미만은 제외', '40', 'profile'],
  ['notify_email', '알림 받을 메일 주소 (쉼표로 여러 개, 비우면 알림 끔)', '', 'ops'],
  ['notify_grades', '알림 보낼 등급 (쉼표 구분)', '강력 추천', 'ops'],
  ['dashboard_url', '대시보드 주소 (메일에 링크로 넣음)', '', 'ops'],
  ['health_zero_runs', '목록 0건이 몇 번 연속되면 경고할지', '3', 'ops'],
  ['batch_size', '한 번의 AI 호출로 분석할 공고 수 (1~5, 1이면 1건씩)', '3', 'ops'],
  ['max_per_target', '수집 대상당 최대 신규 공고 수', '20', 'ops'],
  ['gemini_model', 'Gemini 모델', DEFAULT_MODEL, 'ops'],
];

const DEFAULT_HARD_RULES = [
  ['H1', '경력 7년 이상을 필수로 요구하는 공고'],
  ['H2', "대기/수질/폐기물 환경기사 자격증이 '필수'인 공고 (우대사항이면 해당 없음)"],
  ['H3', '단순 차량 A/S·자동차 정비직 (생산설비가 아닌 차량 정비)'],
  ['H4', '접수가 이미 마감된 공고 (마감일이 오늘보다 이전)'],
];
const DEFAULT_PENALTY_RULES = [
  ['P1', '교대근무 (2조2교대, 3조2교대, 4조3교대 등)', 15],
  ['P2', '희망 근무지 외 지역', 20],
  ['P3', '현재 업종과 같은 업계의 유사 직무 (업종을 적어 주세요)', 15],
];
// 초기 수집 대상: 4개 모듈(사람인 · 잡코리아 · 현대차/기아 · 삼성) / 5개 URL
// [ID, 이름, URL, 수집방식, 파서, 대상별 키워드(비우면 전역 키워드 또는 필터 없음)]
const PORTAL_KEYWORDS = '설비, 보전, 생산기술, 플랜트, 공무, 유틸리티, Utility, 동력, 공조, 수처리, 인프라, Facility, 시설, 에너지, EHS, 안전관리';
const DEFAULT_TARGETS = [
  ['T1', '사람인 · 유틸리티/설비', 'https://www.saramin.co.kr/zf_user/search/recruit?searchType=search&searchword=유틸리티 설비&recruitPage=1&recruitPageCount=40&recruitSort=reg_dt', 'python', 'saramin', ''],
  ['T2', '잡코리아 · 유틸리티/설비', 'https://www.jobkorea.co.kr/Search/?stext=유틸리티 설비&tabType=recruit&ord=RegDtDesc&Page_No=1', 'python', 'jobkorea', ''],
  ['T3', '현대자동차 채용', 'https://talent.hyundai.com/apply/applyList.hc', 'browser', 'hyundai_kia', PORTAL_KEYWORDS],
  ['T4', '기아 채용', 'https://career.kia.com/apply/applyList.kc', 'browser', 'hyundai_kia', PORTAL_KEYWORDS],
  ['T5', '삼성채용', 'https://www.samsungcareers.com/hr/', 'gas', 'samsung', PORTAL_KEYWORDS],
];

// Gemini 응답 JSON 스키마
const ANALYSIS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    company: { type: 'STRING', description: '기업명' },
    title: { type: 'STRING', description: '공고명' },
    location: { type: 'STRING', description: '근무지 (예: 경기 화성시)' },
    work_type: { type: 'STRING', description: '근무형태 요약 (예: 정규직·주간 상근, 정규직·4조2교대, 계약직)' },
    deadline: { type: 'STRING', description: 'YYYY-MM-DD, 상시채용이면 "상시", 알 수 없으면 빈 문자열' },
    salary: { type: 'STRING', description: '공고에 적힌 연봉·급여 (예: 4,000~5,000만원, 월 300만원, 회사 내규에 따름). 적혀 있지 않으면 빈 문자열' },
    career: { type: 'STRING', description: '요구 경력 (예: 신입, 경력 3~7년, 경력 5년 이상, 무관). 알 수 없으면 빈 문자열' },
    shift: { type: 'STRING', description: '교대 여부 (예: 주간, 3조2교대, 4조3교대). 알 수 없으면 빈 문자열' },
    base_score: { type: 'INTEGER', description: '감점 조건을 반영하기 전 순수 적합도 0~100' },
    hard_filter_hits: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { rule_id: { type: 'STRING' }, evidence: { type: 'STRING' } },
        required: ['rule_id', 'evidence'],
      },
    },
    penalty_hits: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { rule_id: { type: 'STRING' }, evidence: { type: 'STRING' } },
        required: ['rule_id', 'evidence'],
      },
    },
    summary: { type: 'ARRAY', items: { type: 'STRING' }, description: '핵심 요약 정확히 3줄' },
    match_points: { type: 'ARRAY', items: { type: 'STRING' } },
    cautions: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['company', 'title', 'location', 'work_type', 'deadline', 'salary', 'career', 'shift', 'base_score',
    'hard_filter_hits', 'penalty_hits', 'summary', 'match_points', 'cautions'],
};

// 묶음 분석 응답: 공고별 결과 + 공고 번호
const BATCH_SCHEMA = {
  type: 'OBJECT',
  properties: {
    results: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: Object.assign({ index: { type: 'INTEGER', description: '공고 번호 (#1이면 1)' } }, ANALYSIS_SCHEMA.properties),
        required: ['index'].concat(ANALYSIS_SCHEMA.required),
      },
    },
  },
  required: ['results'],
};

// ─── 최초 설정 ────────────────────────────────────────────────────────────────
/** 최초 1회 실행: 시트·기본 설정값·시간 트리거를 만든다. 다시 실행해도 기존 데이터는 유지된다. */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  const jobs = ensureSheet_(ss, SHEET_JOBS, JOB_HEADERS);
  jobs.getRange(1, 1, 1, JOB_HEADERS.length).setValues([JOB_HEADERS]).setFontWeight('bold').setBackground('#eef2ff');
  jobs.getRange(1, 1, jobs.getMaxRows(), JOB_HEADERS.length).setNumberFormat('@'); // 날짜 자동 변환 방지
  jobs.setColumnWidths(10, 3, 320);

  const raw = ensureSheet_(ss, SHEET_RAW, RAW_HEADERS);
  raw.getRange(1, 1, 1, RAW_HEADERS.length).setValues([RAW_HEADERS]).setFontWeight('bold').setBackground('#eef2ff');
  raw.getRange(1, 1, raw.getMaxRows(), RAW_HEADERS.length).setNumberFormat('@');

  ensureSheet_(ss, SHEET_LOG, ['시각', '작업', '내용']);

  const cfg = ensureSheet_(ss, SHEET_CONFIG, CONFIG_HEADERS);
  cfg.getRange(1, 1, 1, CONFIG_HEADERS.length).setValues([CONFIG_HEADERS]).setFontWeight('bold').setBackground('#eef2ff');
  if (cfg.getLastRow() <= 1) {
    writeConfig_({
      settings: Object.fromEntries(SETTING_DEFS.map(d => [d[0], d[2]])),
      hardRules: DEFAULT_HARD_RULES.map(r => ({ id: r[0], text: r[1], enabled: true })),
      penaltyRules: DEFAULT_PENALTY_RULES.map(r => ({ id: r[0], text: r[1], points: r[2], enabled: true })),
      targets: DEFAULT_TARGETS.map(t => ({ id: t[0], name: t[1], url: t[2], runner: t[3], parser: t[4], keywords: t[5], enabled: true })),
    });
  }

  // 트리거: 매일 08시·18시 파이프라인, 매시간 대기열 처리
  ScriptApp.getProjectTriggers().forEach(t => {
    if (['runDailyJobPipeline', 'processQueue', 'sendDailyDigest'].includes(t.getHandlerFunction())) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runDailyJobPipeline').timeBased().atHour(8).everyDays(1).inTimezone('Asia/Seoul').create();
  ScriptApp.newTrigger('runDailyJobPipeline').timeBased().atHour(18).everyDays(1).inTimezone('Asia/Seoul').create();
  ScriptApp.newTrigger('processQueue').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('sendDailyDigest').timeBased().atHour(9).everyDays(1).inTimezone('Asia/Seoul').create();
  ScriptApp.newTrigger('sendDailyDigest').timeBased().atHour(19).everyDays(1).inTimezone('Asia/Seoul').create();

  const props = PropertiesService.getScriptProperties();
  const msg = [
    '설정 완료: Jobs / Config / Raw / Log 시트와 트리거(매일 08·18시 수집, 매시간 대기열 분석, 09·19시 메일 알림)를 만들었습니다.',
    props.getProperty('GEMINI_API_KEY') ? 'GEMINI_API_KEY 확인됨' : '⚠ 스크립트 속성에 GEMINI_API_KEY를 추가하세요.',
    props.getProperty('API_TOKEN') ? 'API_TOKEN 확인됨' : '권장: 스크립트 속성에 API_TOKEN(임의의 긴 문자열)을 추가하세요.',
  ].join('\n');
  log_('setup', msg);
  Logger.log(msg);
}

function ensureSheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold').setBackground('#eef2ff');
    sh.setFrozenRows(1);
  }
  return sh;
}

function sheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error(`'${name}' 시트가 없습니다. Apps Script 편집기에서 setup()을 먼저 실행하세요.`);
  return sh;
}

// ─── Web API ─────────────────────────────────────────────────────────────────
function doGet(e) {
  return respond_(() => {
    const p = (e && e.parameter) || {};
    auth_(p.token);
    if (p.action === 'config') return { config: readConfig_() };
    if (p.action === 'status') return { run: runStatus_(), queue: queueStats_() }; // 진행 표시 폴링용 (가벼움)
    if (p.action === 'urls') return { urls: Array.from(knownUrlSet_()), config: readConfig_(), companies: companyRows_().map(r => r[0]) };
    const config = readConfig_();
    return {
      jobs: readJobs_(),
      config,
      queue: queueStats_(),
      health: healthReport_(config),
      run: runStatus_(),
      serverTime: nowStr_(),
    };
  });
}

function doPost(e) {
  return respond_(() => {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    auth_(body.token);
    switch (body.action) {
      case 'updateStatus': return updateStatus_(body.id, body.status);
      case 'saveConfig': {
        writeConfig_(normalizeConfig_(body.config || {}));
        releaseBlocked_(readConfig_());
        log_('saveConfig', '대시보드에서 설정 저장');
        return { config: readConfig_() };
      }
      case 'saveMemo': return saveMemo_(body.id, body.memo);
      case 'blockCompany': return blockCompany_(body.company, !!body.blocked);
      case 'ingest': return ingest_(body.jobs || [], body.source || 'collector');
      case 'companies': return recordCompanies_(body.companies || []);
      case 'report': {           // Python 수집기의 대상별 목록 수집 결과 (0건 감시용)
        (body.reports || []).forEach(r => recordHealth_({ id: r.id, name: r.name, url: r.url }, Number(r.count) || 0, r.error || ''));
        collectorFinished_('');
        return { recorded: (body.reports || []).length };
      }
      case 'collectorStart': {   // Python 수집기가 수집을 시작할 때 (정기 실행도 진행 표시에 나오게)
        collectorStarted_(body.runId);
        return { started: true };
      }
      case 'testNotify': return sendDigest_(true);
      case 'reanalyze': return reanalyze_(body.ids, !!body.all);
      case 'runNow': {
        if (isRunActive_()) return { run: runStatus_(), message: '이미 실행 중입니다. 진행 상황은 상단에 표시됩니다.' };
        const gh = dispatchCollector_(); // GitHub 수집기(사람인·잡코리아·현대차·기아)도 같이 시작
        scheduleOnce_('runPipelineOnce', 5);
        const run = setRun_({
          state: 'scheduled', kind: 'manual', requestedAt: Date.now(), message: '시작 대기 중 (Google 예약 실행, 보통 1~3분)',
          collector: gh.ok ? 'running' : '', ghRequestedAt: gh.ok ? Date.now() : 0, ghError: gh.error || '',
        }, true);
        const note = gh.ok ? 'GitHub 수집기도 함께 시작했습니다.' : gh.error ? `GitHub 수집기는 시작하지 못했습니다: ${gh.error}` : '';
        return { run: Object.assign({ active: true, now: Date.now() }, run), message: `수집을 시작합니다. ${note}`.trim() };
      }
      default: throw new Error('알 수 없는 action: ' + body.action);
    }
  });
}

function respond_(fn) {
  let out;
  try {
    out = Object.assign({ ok: true }, fn());
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function auth_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  if (expected && token !== expected) throw new Error('인증 실패: API 토큰이 올바르지 않습니다.');
}

// ─── Config 시트 읽기/쓰기 ─────────────────────────────────────────────────────
function readConfig_() {
  const sh = sheet_(SHEET_CONFIG);
  const rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, CONFIG_HEADERS.length).getValues() : [];
  const cfg = {
    settings: {}, settingLabels: {}, hardRules: [], penaltyRules: [], targets: [],
    parsers: PARSER_IDS.map(id => ({ id, label: COLLECTORS[id].label, runners: COLLECTORS[id].runners })),
  };
  cfg.settingGroups = {};
  SETTING_DEFS.forEach(d => { cfg.settings[d[0]] = d[2]; cfg.settingLabels[d[0]] = d[1]; cfg.settingGroups[d[0]] = d[3]; });

  rows.forEach(r => {
    const [kind, id, text, value, points, enabled, runner, parser, keywords] = r;
    const on = enabled === true || String(enabled).toUpperCase() === 'TRUE';
    switch (String(kind).trim()) {
      case '설정': if (id) cfg.settings[String(id).trim()] = String(value); break;
      case '제외': if (text) cfg.hardRules.push({ id: String(id), text: String(text), enabled: on }); break;
      case '감점': if (text) cfg.penaltyRules.push({ id: String(id), text: String(text), points: Math.abs(Number(points) || 0), enabled: on }); break;
      case '타깃': if (value) {
        const t = {
          id: String(id), name: String(text), url: String(value).trim(),
          runner: RUNNERS.includes(String(runner).trim()) ? String(runner).trim() : 'gas',
          parser: PARSER_IDS.includes(String(parser).trim()) ? String(parser).trim() : 'auto',
          keywords: String(keywords || ''), enabled: on,
        };
        t.resolvedParser = resolveParser_(t);
        cfg.targets.push(t);
      } break;
    }
  });
  return cfg;
}

/** 대시보드에서 온 설정을 검증·정리하고 비어 있는 ID를 채운다. */
function normalizeConfig_(c) {
  const current = readConfig_();
  const settings = Object.assign({}, current.settings);
  Object.keys(c.settings || {}).forEach(k => { if (k in settings) settings[k] = String(c.settings[k] ?? ''); });

  const withIds = (list, prefix) => {
    const used = new Set(list.map(x => x.id).filter(Boolean));
    let n = 1;
    return list.map(x => {
      if (x.id) return x;
      while (used.has(prefix + n)) n++;
      used.add(prefix + n);
      return Object.assign({}, x, { id: prefix + n });
    });
  };
  const clean = s => String(s ?? '').trim();
  return {
    settings,
    hardRules: withIds((c.hardRules || []).filter(r => clean(r.text))
      .map(r => ({ id: clean(r.id), text: clean(r.text), enabled: r.enabled !== false })), 'H'),
    penaltyRules: withIds((c.penaltyRules || []).filter(r => clean(r.text))
      .map(r => ({ id: clean(r.id), text: clean(r.text), points: Math.min(100, Math.abs(Number(r.points) || 0)), enabled: r.enabled !== false })), 'P'),
    targets: withIds((c.targets || []).filter(t => /^https?:\/\//i.test(clean(t.url)))
      .map(t => ({
        id: clean(t.id), name: clean(t.name) || clean(t.url), url: clean(t.url),
        runner: RUNNERS.includes(t.runner) ? t.runner : 'gas',
        parser: PARSER_IDS.includes(t.parser) ? t.parser : 'auto',
        keywords: clean(t.keywords), enabled: t.enabled !== false,
      })), 'T'),
  };
}

function writeConfig_(cfg) {
  const sh = sheet_(SHEET_CONFIG);
  const rows = [];
  SETTING_DEFS.forEach(d => rows.push(['설정', d[0], d[1], cfg.settings[d[0]] ?? d[2], '', '', '', '', '']));
  cfg.hardRules.forEach(r => rows.push(['제외', r.id, r.text, '', '', !!r.enabled, '', '', '']));
  cfg.penaltyRules.forEach(r => rows.push(['감점', r.id, r.text, '', -Math.abs(r.points), !!r.enabled, '', '', '']));
  cfg.targets.forEach(t => rows.push(['타깃', t.id, t.name, t.url, '', !!t.enabled, t.runner, t.parser || 'auto', t.keywords || '']));

  // 파이프라인(스크립트 잠금)이 돌고 있어도 설정 저장은 바로 되도록 문서 잠금을 쓴다
  const lock = LockService.getDocumentLock();
  lock.waitLock(20000);
  try {
    if (sh.getLastRow() > 1) {
      const old = sh.getRange(2, 1, sh.getLastRow() - 1, CONFIG_HEADERS.length);
      old.clearDataValidations();
      old.clearContent();
    }
    sh.getRange(2, 1, rows.length, CONFIG_HEADERS.length).setValues(rows);
    // 규칙·타깃 행의 '사용' 열은 체크박스로
    const firstRule = 2 + SETTING_DEFS.length;
    const ruleCount = rows.length - SETTING_DEFS.length;
    if (ruleCount > 0) sh.getRange(firstRule, 6, ruleCount, 1).insertCheckboxes();
    sh.getRange(2, 4, SETTING_DEFS.length, 1).setWrap(true);
  } finally {
    lock.releaseLock();
  }
}

// ─── Jobs 시트 ────────────────────────────────────────────────────────────────
/** Jobs 시트. 예전에 만든 시트에는 나중에 추가한 열의 머리글을 채운다 (setup을 다시 실행하지 않아도 되게) */
function jobsSheet_() {
  const sh = sheet_(SHEET_JOBS);
  const short = JOB_HEADERS.length - sh.getMaxColumns();
  if (short > 0) sh.insertColumnsAfter(sh.getMaxColumns(), short);
  const head = sh.getRange(1, COL_EXTRA, 1, JOB_HEADERS.length - COL_EXTRA + 1);
  if (head.getDisplayValues()[0].some(v => !v)) {
    head.setValues([JOB_HEADERS.slice(COL_EXTRA - 1)]).setFontWeight('bold').setBackground('#eef2ff');
  }
  return sh;
}

function readJobs_() {
  const sh = jobsSheet_();
  if (sh.getLastRow() <= 1) return [];
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, JOB_HEADERS.length).getDisplayValues();
  const companies = new Map(companyRows_().map(r => [companyKey_(r[0]), r]));
  return rows.filter(r => r[0]).map(r => {
    const o = {};
    JOB_KEYS.forEach((k, i) => { o[k] = r[i]; });
    o.score = Number(o.score) || 0;
    const c = companies.get(companyKey_(o.company));
    o.employees = c ? Number(c[1]) || 0 : 0;
    o.companyType = c ? c[2] : '';
    return o;
  });
}

// ─── Company 시트 (수집기가 확인한 기업 규모) ─────────────────────────────────
function companyRows_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_COMPANY);
  if (!sh || sh.getLastRow() <= 1) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, COMPANY_HEADERS.length).getDisplayValues().filter(r => r[0]);
}

function recordCompanies_(list) {
  const sh = ensureSheet_(SpreadsheetApp.getActiveSpreadsheet(), SHEET_COMPANY, COMPANY_HEADERS);
  const rows = new Map(companyRows_().map(r => [companyKey_(r[0]), r]));
  const today = nowStr_();
  let saved = 0;
  list.forEach(c => {
    const key = companyKey_(c.name);
    const n = Math.round(Number(c.employees) || 0);
    if (!key || n <= 0) return;
    rows.set(key, [String(c.name), String(n), String(c.type || ''), today]);
    saved++;
  });
  if (saved) {
    const values = Array.from(rows.values());
    sh.getRange(2, 1, values.length, COMPANY_HEADERS.length).setNumberFormat('@').setValues(values);
  }
  return { saved };
}

function updateStatus_(id, status) {
  if (!STATUSES.includes(status)) throw new Error('잘못된 상태: ' + status);
  const sh = sheet_(SHEET_JOBS);
  const n = sh.getLastRow() - 1;
  if (n < 1) throw new Error('공고가 없습니다.');
  const ids = sh.getRange(2, 1, n, 1).getDisplayValues();
  const idx = ids.findIndex(r => r[0] === id);
  if (idx < 0) throw new Error('공고를 찾을 수 없습니다: ' + id);
  sh.getRange(idx + 2, COL_STATUS).setValue(status);
  return { id, status };
}

function saveMemo_(id, memo) {
  const sh = jobsSheet_();
  const n = sh.getLastRow() - 1;
  const idx = n < 1 ? -1 : sh.getRange(2, 1, n, 1).getDisplayValues().findIndex(r => r[0] === id);
  if (idx < 0) throw new Error('공고를 찾을 수 없습니다: ' + id);
  const text = String(memo || '').trim().slice(0, MAX_MEMO_CHARS);
  // 수식으로 해석되지 않게 '=', '+'로 시작하면 앞에 따옴표를 붙인다
  sh.getRange(idx + 2, COL_MEMO).setNumberFormat('@').setValue(/^[=+]/.test(text) ? "'" + text : text);
  return { id, memo: text };
}

// ─── 회사 차단 ───────────────────────────────────────────────────────────────
function blockedKeys_(cfg) {
  return new Set(String(cfg.settings.blocked_companies || '').split('\n').map(companyKey_).filter(Boolean));
}

function blockCompany_(company, blocked) {
  const name = String(company || '').trim();
  const key = companyKey_(name);
  if (!key) throw new Error('회사 이름이 없습니다.');
  const cfg = readConfig_();
  const list = String(cfg.settings.blocked_companies || '').split('\n').map(x => x.trim())
    .filter(x => x && companyKey_(x) !== key);
  if (blocked) list.push(name);
  cfg.settings.blocked_companies = list.join('\n');
  writeConfig_(cfg);
  if (!blocked) releaseBlocked_(cfg);
  log_('blockCompany', `${name} ${blocked ? '차단' : '차단 해제'}`);
  return { blocked_companies: cfg.settings.blocked_companies };
}

/** 차단이 풀린 회사의 대기열 공고를 다시 분석 대기로 */
function releaseBlocked_(cfg) {
  const sh = sheet_(SHEET_RAW);
  if (sh.getLastRow() <= 1) return;
  const keys = blockedKeys_(cfg);
  let count = 0;
  sh.getRange(2, 1, sh.getLastRow() - 1, RAW_HEADERS.length).getDisplayValues().forEach((r, i) => {
    if (r[9] !== '차단' || keys.has(companyKey_(r[3]))) return;
    sh.getRange(i + 2, 10, 1, 3).setValues([['대기', '0', '회사 차단 해제']]);
    count++;
  });
  if (count) scheduleOnce_('processQueueOnce', 30);
}

/** URL → 시트 행 번호 맵 */
function jobRowIndex_() {
  const sh = sheet_(SHEET_JOBS);
  const map = new Map();
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 13, sh.getLastRow() - 1, 1).getDisplayValues()
      .forEach((r, i) => { if (r[0]) map.set(normUrl_(r[0]), i + 2); });
  }
  return map;
}

/**
 * 분석 결과를 Jobs에 저장. URL이 이미 있으면 덮어쓰되 공고ID·수집일·사용자상태는 유지한다.
 * (사용자상태 열은 건드리지 않으므로 분석 도중 대시보드에서 바꾼 상태가 지워지지 않는다)
 */
function upsertJob_(index, rec) { // 반환: 시트 행 번호
  const sh = jobsSheet_();
  const url = normUrl_(rec.url);
  const row = index.get(url);
  const valuesA = [rec.id, rec.collectedAt, rec.company, rec.title, rec.location, rec.workType, rec.deadline,
    rec.grade, String(rec.score), rec.summary, rec.matchPoints, rec.cautions, rec.url];
  const valuesB = [rec.source, rec.analyzedAt];
  const extra = [rec.salary, rec.career, rec.shift];
  if (row) {
    const keep = sh.getRange(row, 1, 1, 2).getDisplayValues()[0]; // 기존 ID, 수집일 유지
    valuesA[0] = keep[0] || valuesA[0];
    valuesA[1] = keep[1] || valuesA[1];
    sh.getRange(row, 1, 1, 13).setValues([valuesA]);
    sh.getRange(row, 15, 1, 2).setValues([valuesB]);
    sh.getRange(row, COL_EXTRA, 1, extra.length).setNumberFormat('@').setValues([extra]);
    return row;
  } else {
    const rowNo = sh.getLastRow() + 1;
    sh.getRange(rowNo, 1, 1, JOB_HEADERS.length).setNumberFormat('@')
      .setValues([valuesA.concat(['미확인'], valuesB, [''], extra, [''])]);
    index.set(url, rowNo);
    return rowNo;
  }
}

// ─── Raw 대기열 ───────────────────────────────────────────────────────────────
function knownUrlSet_() {
  const set = new Set(jobRowIndex_().keys());
  const raw = sheet_(SHEET_RAW);
  if (raw.getLastRow() > 1) {
    raw.getRange(2, 1, raw.getLastRow() - 1, 1).getDisplayValues().forEach(r => { if (r[0]) set.add(normUrl_(r[0])); });
  }
  return set;
}

function appendRaw_(items) {
  if (!items.length) return;
  const sh = sheet_(SHEET_RAW);
  const now = nowStr_();
  const rows = items.map(it => [
    normUrl_(it.url), now, String(it.source || ''), String(it.company || ''), String(it.title || ''),
    String(it.location || ''), String(it.workType || ''), String(it.deadline || ''),
    String(it.body || '').slice(0, MAX_BODY_CHARS), '대기', '0', '',
    (it.images || []).filter(u => /^https?:\/\//i.test(u)).slice(0, 8).join('\n'),
  ]);
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, RAW_HEADERS.length).setNumberFormat('@').setValues(rows);
}

/** 외부 수집기(Python)가 보낸 공고를 대기열에 넣고 분석을 예약한다. */
function ingest_(jobs, source) {
  const known = knownUrlSet_();
  const fresh = [];
  let skipped = 0;
  jobs.forEach(j => {
    const url = normUrl_(j.url);
    if (!url || known.has(url)) { skipped++; return; }
    known.add(url);
    fresh.push(Object.assign({}, j, { url, source: j.source || source }));
  });
  appendRaw_(fresh);
  if (fresh.length) {
    scheduleOnce_('processQueueOnce', 30);
    if (!isRunActive_()) {
      setRun_({ state: 'scheduled', kind: 'collector', requestedAt: Date.now(), collected: fresh.length,
        message: `수집기에서 새 공고 ${fresh.length}건 수신 → 분석 대기 중` }, true);
    } else {
      const cur = readRun_();
      const patch = { collected: (cur.collected || 0) + fresh.length };
      if (cur.state === 'collector') patch.message = `GitHub 수집기에서 새 공고 ${patch.collected}건 수신 → 곧 분석`;
      setRun_(patch);
    }
  }
  log_('ingest', `${source}: 신규 ${fresh.length}건, 중복 ${skipped}건`);
  return { added: fresh.length, skipped };
}

/** 지정 공고(또는 숨김 제외 전체)를 다시 분석 대기로 돌린다. 설정을 바꾼 뒤 사용. */
function reanalyze_(ids, all) {
  const jobs = readJobs_();
  const targetUrls = new Set(jobs
    .filter(j => all ? j.status !== '숨김' : (ids || []).includes(j.id))
    .map(j => normUrl_(j.url)));
  const sh = sheet_(SHEET_RAW);
  let count = 0;
  if (sh.getLastRow() > 1) {
    const range = sh.getRange(2, 1, sh.getLastRow() - 1, RAW_HEADERS.length);
    const vals = range.getDisplayValues();
    vals.forEach(r => {
      if (targetUrls.has(normUrl_(r[0]))) { r[9] = '대기'; r[10] = '0'; r[11] = '재분석 요청'; count++; }
    });
    if (count) sh.getRange(2, 10, vals.length, 3).setValues(vals.map(r => [r[9], r[10], r[11]]));
  }
  if (count) scheduleOnce_('processQueueOnce', 5);
  log_('reanalyze', `${count}건 재분석 대기`);
  return { queued: count, message: `${count}건을 재분석 대기열에 넣었습니다.` };
}

/** 편집기에서 직접 실행: 추천·관심 공고 중 연봉·경력·교대 정보가 모두 빈 것만 다시 분석한다 */
function reanalyzeRecommended() {
  const ids = readJobs_()
    .filter(j => j.status !== '숨김' && (j.status === '관심' || j.grade === GRADE.STRONG || j.grade === GRADE.REVIEW))
    .filter(j => !j.salary && !j.career && !j.shift)
    .map(j => j.id);
  Logger.log(reanalyze_(ids, false).message);
}

function queueStats_() {
  const sh = sheet_(SHEET_RAW);
  const s = { pending: 0, error: 0 };
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 10, sh.getLastRow() - 1, 2).getDisplayValues().forEach(r => {
      if (r[0] === '대기') s.pending++;
      else if (r[0] === '중복') s.merged = (s.merged || 0) + 1;
      else if (r[0] === '오류' && Number(r[1]) < MAX_ATTEMPTS) s.pending++;
      else if (r[0] === '오류') s.error++;
    });
  }
  return s;
}

// ─── 파이프라인 ───────────────────────────────────────────────────────────────
/** 시간 트리거로 실행: 수집(방식=gas) → 대기열 AI 분석 → Jobs 저장 */
function runDailyJobPipeline() {
  const lock = LockService.getScriptLock();
  const prev = readRun_();
  const manual = prev.state === 'scheduled' && prev.kind === 'manual';
  if (!lock.tryLock(5000)) {
    log_('pipeline', '다른 작업이 실행 중이라 건너뜀');
    if (manual) { // 수동 요청은 버리지 않고 1분 뒤 다시 시도
      scheduleOnce_('runPipelineOnce', 60);
      setRun_({ message: '다른 작업이 끝나길 기다리는 중 (1분 뒤 재시도)' });
    }
    return;
  }
  const deadline = Date.now() + MAX_RUN_MS;
  const carry = manual || prev.collector === 'running'
    ? { collector: prev.collector || '', ghRequestedAt: prev.ghRequestedAt || 0, ghError: prev.ghError || '', gh: prev.gh, collected: prev.collected || 0 }
    : { collected: 0 };
  setRun_(Object.assign({
    state: 'collecting', kind: manual ? 'manual' : 'auto', requestedAt: prev.requestedAt || Date.now(),
    startedAt: Date.now(), message: '수집 준비 중', analyzed: 0, merged: 0, failed: 0, remaining: 0,
  }, carry), true);
  try {
    const cfg = readConfig_();
    const base = readRun_().collected || 0; // GitHub 수집기가 먼저 보낸 공고 수
    const collected = collectGasTargets_(cfg, Date.now() + MAX_RUN_MS * 0.4);
    setRun_({ collected: base + collected, message: `수집 완료: 새 공고 ${collected}건` });
    const r = analyzeQueue_(cfg, deadline);
    log_('pipeline', `수집 ${collected}건 / 분석 ${r.done}건, 중복 ${r.merged}건, 오류 ${r.failed}건, 남은 대기 ${r.remaining}건`);
    finishRun_(r);
  } catch (err) {
    setRun_({ state: 'error', finishedAt: Date.now(), message: '오류: ' + String(err && err.message || err).slice(0, 200) });
    log_('pipeline 오류', String(err && err.stack || err));
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/** 대기열(Raw)만 분석. 매시간 트리거 + 수집기 수신 직후 + 시간 한도로 끊긴 실행의 이어하기 */
function processQueue() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    // 다른 실행(수집 파이프라인)이 돌고 있으면 대기열이 그냥 남지 않게 1분 뒤 다시 시도
    if (queueStats_().pending > 0) scheduleOnce_('processQueueOnce', 60);
    return;
  }
  try {
    if (queueStats_().pending === 0) {
      const prev = readRun_();
      if (RUN_ACTIVE.includes(prev.state) && prev.state !== 'scheduled') finishRun_({ done: 0, failed: 0, merged: 0, remaining: 0 });
      return;
    }
    const prev = readRun_();
    if (['continuing', 'collector', 'analyzing'].includes(prev.state)) setRun_({ state: 'analyzing', message: '이어서 분석 중' });
    else setRun_({
      state: 'analyzing', kind: prev.state === 'scheduled' ? prev.kind : 'queue', requestedAt: prev.requestedAt || Date.now(),
      collector: prev.state === 'scheduled' ? (prev.collector || '') : '', gh: prev.state === 'scheduled' ? prev.gh : undefined,
      startedAt: Date.now(), message: '대기열 분석 시작', collected: prev.state === 'scheduled' ? (prev.collected || 0) : 0,
      analyzed: 0, merged: 0, failed: 0, remaining: 0,
    }, true);
    const r = analyzeQueue_(readConfig_(), Date.now() + MAX_RUN_MS);
    log_('queue', `분석 ${r.done}건, 중복 ${r.merged}건, 오류 ${r.failed}건, 남은 대기 ${r.remaining}건`);
    finishRun_(r, r.done > 0 || r.failed > 0 || r.merged > 0);
  } catch (err) {
    setRun_({ state: 'error', finishedAt: Date.now(), message: '오류: ' + String(err && err.message || err).slice(0, 200) });
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/** 분석 한 구간이 끝났을 때: 남은 공고가 있으면 이어서 예약, 없으면 완료로 기록 */
function finishRun_(r, progressed) {
  const cur = readRun_();
  if (r.remaining > 0 && progressed !== false) {
    scheduleOnce_('processQueueOnce', 60);
    setRun_({ state: 'continuing', remaining: r.remaining, message: `남은 ${r.remaining}건은 1분 뒤 이어서 분석합니다` });
    return;
  }
  if (cur.collector === 'running') { // GitHub 수집기가 아직 공고를 보내는 중 → 끝날 때까지 기다린다
    setRun_({ state: 'collector', remaining: r.remaining || 0, message: collectorMessage_(cur) });
    return;
  }
  const parts = [];
  if (cur.kind !== 'queue') parts.push(`새 공고 ${cur.collected || 0}건`);
  parts.push(`분석 ${cur.analyzed || 0}건`);
  if (cur.merged) parts.push(`중복 묶음 ${cur.merged}건`);
  if (cur.failed) parts.push(`분석 실패 ${cur.failed}건`);
  if (r.remaining) parts.push(`남은 대기 ${r.remaining}건`);
  const ghNote = cur.collector === 'failed' ? ' · ⚠ GitHub 수집기 실패 (Actions 로그 확인)'
    : cur.ghError ? ' · ⚠ GitHub 수집기 시작 실패: ' + cur.ghError : '';
  setRun_({ state: cur.collector === 'failed' ? 'error' : 'done', finishedAt: Date.now(), remaining: r.remaining || 0,
    message: '완료: ' + parts.join(' · ') + ghNote });
}

/** 1회성 트리거용 래퍼 (자기 트리거를 지우고 실행) */
function processQueueOnce() { clearOnce_('processQueueOnce'); processQueue(); }
function runPipelineOnce() { clearOnce_('runPipelineOnce'); runDailyJobPipeline(); }

/** 1회성 트리거 예약. 예정 시각이 한참 지나도록 남아 있는 예약은 죽은 것으로 보고 새로 만든다 */
function scheduleOnce_(handler, seconds) {
  const props = PropertiesService.getScriptProperties();
  const key = 'ONCE_' + handler;
  const dueKey = key + '_DUE';
  const triggers = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === handler);
  const id = props.getProperty(key);
  const alive = Date.now() < Number(props.getProperty(dueKey) || 0) + ONCE_GRACE_MS;
  if (alive && triggers.some(t => t.getUniqueId() === id)) return;
  triggers.forEach(t => ScriptApp.deleteTrigger(t)); // 실행이 끝났거나 멈춘 예약 정리
  const delay = Math.max(1, seconds) * 1000;
  const t = ScriptApp.newTrigger(handler).timeBased().after(delay).create();
  props.setProperty(key, t.getUniqueId());
  props.setProperty(dueKey, String(Date.now() + delay));
}

function clearOnce_(handler) {
  const props = PropertiesService.getScriptProperties();
  const key = 'ONCE_' + handler;
  const id = props.getProperty(key);
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getUniqueId() === id) ScriptApp.deleteTrigger(t); });
  props.deleteProperty(key);
}

/**
 * 대기열(Raw) 분석
 *   ① 분석 전 중복 확인: 기업명+공고명이 이미 Jobs에 있으면(다른 사이트 같은 공고) AI 호출 없이 묶는다
 *   ② 묶음 분석: batch_size건씩 한 번의 Gemini 호출로 분석 (이미지 공고·재시도 공고는 1건씩)
 *   ③ 분석 후 중복 확인: 목록에 기업명이 없던 공고는 AI가 찾은 기업명으로 다시 확인
 */
function analyzeQueue_(cfg, deadline) {
  const sh = sheet_(SHEET_RAW);
  // failed = 이번에 실패한 건수(재시도 포함), gaveUp = 재시도 횟수를 다 써서 최종 실패한 건수
  const result = { done: 0, failed: 0, gaveUp: 0, merged: 0, remaining: 0 };
  if (sh.getLastRow() <= 1) return result;

  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, RAW_HEADERS.length).getDisplayValues();
  const index = jobRowIndex_();
  const dups = dupIndex_();
  const batchSize = Math.max(1, Math.min(5, Math.round(Number(cfg.settings.batch_size) || 1)));
  const interval = Number(PropertiesService.getScriptProperties().getProperty('GEMINI_MIN_INTERVAL_MS') || 4000);
  let lastCall = 0;

  const setStatus = (p, status, memo) =>
    sh.getRange(p.rowNo, 10, 1, 3).setValues([[status, String(p.tries + 1), String(memo || '').slice(0, 300)]]);

  // 대기 중인 행 + 분석 전 중복 확인
  const queue = [];
  const blocked = blockedKeys_(cfg);
  rows.forEach((r, i) => {
    const tries = Number(r[10]) || 0;
    if (!(r[9] === '대기' || (r[9] === '오류' && tries < MAX_ATTEMPTS))) return;
    const p = { rowNo: i + 2, tries, item: rawToItem_(r) };
    if (!index.has(normUrl_(p.item.url)) && blocked.has(companyKey_(p.item.company))) { setStatus(p, '차단', '차단한 회사'); return; }
    if (!index.has(normUrl_(p.item.url))) { // 재분석(이미 Jobs에 있는 URL)은 중복 확인 안 함
      const d = findDuplicate_(dups, p.item.company, p.item.title, p.item.url);
      if (d) { mergeDuplicate_(d, p.item); setStatus(p, '중복', `같은 공고: ${d.id} (${d.source})`); result.merged++; return; }
    }
    queue.push(p);
  });

  const total = queue.length;
  const loggedErrors = new Set(); // 같은 오류는 Log 시트에 한 번만
  let processed = 0;
  const run0 = readRun_();
  const base = { analyzed: run0.analyzed || 0, merged: run0.merged || 0, failed: run0.failed || 0 };
  const progress = () => setRun_({
    state: 'analyzing', done: processed, total,
    analyzed: base.analyzed + result.done, merged: base.merged + result.merged, failed: base.failed + result.gaveUp,
    message: total ? `AI 분석 중 ${processed}/${total}` : '분석할 공고 없음',
  });
  progress();

  // 묶음 구성
  const groups = [];
  let cur = [];
  queue.forEach(p => {
    if (batchSize <= 1 || p.tries > 0 || needsImages_(p.item)) { groups.push([p]); return; }
    cur.push(p);
    if (cur.length >= batchSize) { groups.push(cur); cur = []; }
  });
  if (cur.length) groups.push(cur);

  for (const g of groups) {
    if (Date.now() > deadline) { result.remaining += g.length; continue; }
    const wait = interval - (Date.now() - lastCall);
    if (wait > 0) Utilities.sleep(wait);
    lastCall = Date.now();

    let results;
    try {
      results = g.length === 1 ? [analyzeWithGemini_(cfg, g[0].item)] : analyzeBatch_(cfg, g.map(p => p.item));
    } catch (err) {
      const msg = String(err && err.message || err);
      // 키·모델 설정 문제는 모든 공고가 똑같이 실패한다 → 시도 횟수를 쓰지 않고 바로 중단 (공고는 대기 상태 유지)
      if (/Gemini 404|GEMINI_API_KEY|API key not valid|PERMISSION_DENIED/i.test(msg)) throw new Error('Gemini 설정 오류: ' + msg);
      if (!loggedErrors.has(msg)) { loggedErrors.add(msg); log_('analyze 오류', `${g.map(p => p.item.title).join(' / ').slice(0, 120)} → ${msg.slice(0, 500)}`); }
      g.forEach(p => {
        setStatus(p, '오류', msg);
        result.failed++;
        if (p.tries + 1 < MAX_ATTEMPTS) result.remaining++; else result.gaveUp++;
      });
      processed += g.length;
      progress();
      continue;
    }

    g.forEach((p, k) => {
      const ai = results[k];
      if (!ai) {
        setStatus(p, '오류', '묶음 분석 결과에 빠짐 → 다음 실행에서 단독 분석');
        result.failed++;
        result.remaining++;
        return;
      }
      try {
        const rec = buildJobRecord_(cfg, p.item, ai);
        if (!index.has(normUrl_(rec.url))) {
          const d = findDuplicate_(dups, rec.company, rec.title, rec.url);
          if (d) { mergeDuplicate_(d, p.item); setStatus(p, '중복', `같은 공고: ${d.id} (${d.source})`); result.merged++; return; }
        }
        const rowNo = upsertJob_(index, rec);
        addDuplicateEntry_(dups, rec, rowNo);
        setStatus(p, '완료', p.item.images.length && needsImages_(p.item) ? '이미지 공고' : '');
        result.done++;
      } catch (err) {
        const msg = String(err && err.message || err);
        if (!loggedErrors.has(msg)) { loggedErrors.add(msg); log_('analyze 오류', `${p.item.title} → ${msg.slice(0, 500)}`); }
        setStatus(p, '오류', msg);
        result.failed++;
        if (p.tries + 1 < MAX_ATTEMPTS) result.remaining++; else result.gaveUp++;
      }
    });
    processed += g.length;
    progress();
  }
  return result;
}

/** 편집기에서 직접 실행: 분석에 실패한 공고를 모두 다시 대기로 돌리고 분석을 예약한다 */
function retryFailed() {
  const sh = sheet_(SHEET_RAW);
  let count = 0;
  if (sh.getLastRow() > 1) {
    const range = sh.getRange(2, 10, sh.getLastRow() - 1, 3);
    const vals = range.getDisplayValues().map(r => {
      if (r[0] !== '오류') return r;
      count++;
      return ['대기', '0', '실패 건 재시도'];
    });
    if (count) range.setValues(vals);
  }
  if (count) scheduleOnce_('processQueueOnce', 5);
  log_('retryFailed', `${count}건 재분석 대기`);
}

function rawToItem_(r) {
  return {
    url: r[0], collectedAt: r[1], source: r[2], company: r[3], title: r[4],
    location: r[5], workType: r[6], deadline: r[7], body: r[8],
    images: String(r[12] || '').split('\n').map(x => x.trim()).filter(Boolean),
  };
}

/** 본문에서 '[목록 정보] …' 머리말을 뺀 실제 본문 */
function coreBody_(item) {
  return String(item.body || '').replace(/^\[목록 정보\][^\n]*\n*/, '').trim();
}

/** 본문 글자가 거의 없고 이미지가 있으면 이미지 공고 */
function needsImages_(item) {
  return (item.images || []).length > 0 && coreBody_(item).length < IMAGE_TEXT_THRESHOLD;
}

// ─── 사이트 간 중복 ───────────────────────────────────────────────────────────
function companyKey_(s) {
  return String(s || '').toLowerCase()
    .replace(/\(주\)|㈜|주식회사|\(유\)|유한회사|\(재\)|재단법인|\(사\)|사단법인/g, '')
    .replace(/[^0-9a-z가-힣]/g, '');
}

const TITLE_STOPWORDS = /(신입\s*\/?\s*경력|신입사원|경력사원|신입|경력|채용|모집|사원|직원|정규직|계약직|담당자|각\s*부문|수시|공고)/g;

function titleKey_(title, company) {
  let t = String(title || '').toLowerCase()
    .replace(/\[[^\]]*\]|【[^】]*】|<[^>]*>/g, ' '); // [코스닥] 같은 머리표만 제거 (괄호 안은 직무명인 경우가 많아 유지)
  const c = String(company || '').replace(/\(주\)|㈜|주식회사/g, '').trim().toLowerCase();
  if (c) t = t.split(c).join(' ');
  return t.replace(TITLE_STOPWORDS, ' ').replace(/[^0-9a-z가-힣]/g, '');
}

function bigrams_(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

function similarity_(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams_(a), B = bigrams_(b);
  let inter = 0;
  A.forEach(x => { if (B.has(x)) inter++; });
  return inter / (A.size + B.size - inter || 1);
}

/** Jobs 시트의 기업명·공고명 색인 */
function dupIndex_() {
  const sh = sheet_(SHEET_JOBS);
  if (sh.getLastRow() <= 1) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, JOB_HEADERS.length).getDisplayValues()
    .map((r, i) => ({ row: i + 2, id: r[0], ck: companyKey_(r[2]), tk: titleKey_(r[3], r[2]), url: normUrl_(r[12]), source: r[14] }))
    .filter(e => e.ck && e.tk);
}

function addDuplicateEntry_(dups, rec, rowNo) {
  const ck = companyKey_(rec.company), tk = titleKey_(rec.title, rec.company);
  if (ck && tk && !dups.some(d => d.row === rowNo)) dups.push({ row: rowNo, id: rec.id, ck, tk, url: normUrl_(rec.url), source: rec.source });
}

/** 기업명이 같고 공고명이 거의 같은(바이그램 유사도 0.75 이상) 다른 URL의 공고 */
function findDuplicate_(dups, company, title, url) {
  const ck = companyKey_(company), tk = titleKey_(title, company);
  if (!ck || tk.length < 2) return null;
  const u = normUrl_(url);
  let best = null, bestSim = 0;
  dups.forEach(d => {
    if (d.ck !== ck || d.url === u) return;
    const sim = similarity_(d.tk, tk);
    if (sim > bestSim) { best = d; bestSim = sim; }
  });
  return bestSim >= 0.75 ? best : null;
}

/** 기존 공고의 '중복출처' 열에 '출처|URL' 한 줄 추가 */
function mergeDuplicate_(d, item) {
  const cell = sheet_(SHEET_JOBS).getRange(d.row, COL_DUPS);
  const lines = String(cell.getDisplayValue() || '').split('\n').filter(Boolean);
  const line = `${item.source || '다른 사이트'}|${normUrl_(item.url)}`;
  if (!lines.some(l => l.split('|')[1] === normUrl_(item.url))) {
    lines.push(line);
    cell.setNumberFormat('@').setValue(lines.join('\n'));
  }
}

// ─── Gemini 분석 ──────────────────────────────────────────────────────────────
function systemPrompt_(cfg) {
  const s = cfg.settings;
  const hard = cfg.hardRules.filter(r => r.enabled);
  const pen = cfg.penaltyRules.filter(r => r.enabled);
  const today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  return [
    '너는 한국 제조업 설비·유틸리티 분야에 정통한 커리어 컨설턴트다. 채용공고를 지원자 프로필과 비교해 냉정하게 평가하고, 지정된 JSON 스키마로만 답한다.',
    '',
    '## 지원자 프로필', s.profile_summary,
    '', '## 자격증', s.certifications,
    '', '## 희망 직무 키워드', s.keywords,
    '', '## 희망 근무지', s.regions,
    '',
    '## 즉시 제외 조건 (해당하면 hard_filter_hits에 rule_id와 공고 속 근거를 기록)',
    hard.length ? hard.map(r => `- [${r.id}] ${r.text}`).join('\n') : '- (없음)',
    '',
    '## 감점 조건 (해당하면 penalty_hits에 rule_id와 근거를 기록. 감점은 시스템이 따로 적용하므로 base_score에는 반영하지 말 것)',
    pen.length ? pen.map(r => `- [${r.id}] ${r.text} (-${r.points}점)`).join('\n') : '- (없음)',
    '',
    '## base_score 채점 기준 (0~100, 감점 조건과 무관한 순수 적합도)',
    '- 직무 일치도 45점: 희망 직무 키워드·프로필 직무와 실제 담당 업무가 얼마나 같은가',
    '- 핵심 역량 매칭 35점: 프로필의 구체 경험(설비, 수처리, 예지보전, 안전관리 등)이 요구·우대사항에 얼마나 쓰이는가',
    '- 경력 수준 적합 20점: 요구 연차·직급이 지원자 경력과 맞는가',
    '',
    '## 판정 규칙',
    `- 오늘 날짜는 ${today} (한국 시간)이다. 마감일이 오늘보다 이전이면 '마감' 관련 제외 조건에 해당한다.`,
    '- 공고 내용에 근거가 분명할 때만 조건에 해당한다고 판정한다. 추측으로 판정하지 않는다.',
    "- '우대', '가능자', '소지자 우대'는 '필수'가 아니다. 'n년 이상' 요구는 필수 요건으로 본다.",
    '- rule_id는 위 목록의 ID만 사용한다. 근거(evidence)는 공고 문구를 짧게 인용해 40자 이내로 쓴다.',
    '- summary: 정확히 3개. ①회사·직무 ②주요 업무 ③자격요건·근무조건. 각 60자 이내.',
    '- match_points: 지원자 강점이 공고 요구와 맞닿는 지점 1~4개, 구체적으로 (예: "공기압축기 운영 경험 → 유틸리티 설비 운영 업무").',
    '- cautions: 제외·감점 조건 외에 주의할 점 0~3개 (예: 계약직, 연봉 정보 없음, 본문 정보 부족).',
    '- 본문이 부실하면 그 사실을 cautions에 쓰고 보수적으로 채점한다.',
    '- 공고 본문이 이미지로 첨부되면 이미지 속 글자를 읽어 본문으로 삼는다.',
    '- company/title/location/work_type/deadline은 공고에서 확인한 값으로 채운다.',
    '- salary/career/shift는 공고에 적힌 내용만 옮긴다. 추정하거나 업계 평균으로 채우지 말고, 없으면 빈 문자열로 둔다.',
  ].join('\n');
}

function itemPrompt_(item, maxBody) {
  return [
    '[목록에서 수집한 정보]',
    `기업명: ${item.company || '(미상)'}`,
    `공고명: ${item.title || '(미상)'}`,
    `근무지: ${item.location || '(미상)'}`,
    `근무형태: ${item.workType || '(미상)'}`,
    `마감: ${item.deadline || '(미상)'}`,
    `출처: ${item.source || ''} / ${item.url}`,
    '',
    '[공고 본문]',
    String(item.body || '(본문 없음)').slice(0, maxBody),
  ].join('\n');
}

/** 설정의 모델명. 비었거나 지원이 끝난 2.5 Flash가 남아 있으면 기본 모델로 바꿔 쓴다 */
function modelName_(cfg) {
  const m = String(cfg.settings.gemini_model || '').trim();
  return !m || m === 'gemini-2.5-flash' ? DEFAULT_MODEL : m;
}

/** 공고 1건 분석 (본문이 이미지면 이미지도 첨부) */
function analyzeWithGemini_(cfg, item) {
  const parts = [{ text: itemPrompt_(item, MAX_PROMPT_BODY) }];
  if (needsImages_(item)) {
    const imgs = fetchImageParts_(item.images, item.url);
    if (imgs.length) parts.push({ text: `[공고 본문 이미지 ${imgs.length}장 첨부]` }, ...imgs);
  }
  return callGemini_(modelName_(cfg), systemPrompt_(cfg), parts, ANALYSIS_SCHEMA, 512);
}

/** 공고 여러 건을 한 번에 분석. 반환 배열은 items와 같은 순서 (빠진 건은 undefined) */
function analyzeBatch_(cfg, items) {
  const system = systemPrompt_(cfg) + '\n\n## 묶음 분석\n' +
    `- 아래 공고 ${items.length}건을 서로 섞지 말고 각각 독립적으로 평가한다.\n` +
    '- results 배열에 공고마다 하나씩, index에 공고 번호(#1, #2 …의 숫자)를 넣는다.';
  const user = items.map((it, i) => `===== 공고 #${i + 1} =====\n${itemPrompt_(it, MAX_BATCH_BODY)}`).join('\n\n');
  const out = callGemini_(modelName_(cfg), system, [{ text: user }], BATCH_SCHEMA, 1024);
  const arr = [];
  (out.results || []).forEach(r => {
    const i = Number(r.index) - 1;
    if (i >= 0 && i < items.length && !arr[i]) arr[i] = r;
  });
  return items.map((_, i) => arr[i]);
}

/** 이미지 URL → Gemini inline_data 파트. 장식용 작은 이미지는 빼고 큰 이미지 순으로 최대 MAX_IMAGES장 */
function fetchImageParts_(urls, referer) {
  const ok = /^image\/(png|jpe?g|webp|heic|heif)$/i;
  const got = [];
  (urls || []).slice(0, 6).forEach(u => {
    try {
      const res = UrlFetchApp.fetch(u, { muteHttpExceptions: true, headers: { 'User-Agent': UA, Referer: referer } });
      if (res.getResponseCode() !== 200) return;
      const blob = res.getBlob();
      const type = String(blob.getContentType() || '').split(';')[0];
      const bytes = blob.getBytes();
      if (!ok.test(type) || bytes.length < 15000 || bytes.length > 4500000) return;
      got.push({ size: bytes.length, part: { inlineData: { mimeType: type, data: Utilities.base64Encode(bytes) } } });
    } catch (e) { /* 이미지 하나 실패는 무시 */ }
  });
  return got.sort((a, b) => b.size - a.size).slice(0, MAX_IMAGES).map(x => x.part);
}

function callGemini_(model, system, parts, schema, thinkingBudget) {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('스크립트 속성에 GEMINI_API_KEY가 없습니다.');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const payload = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: schema,
      // 2.x는 thinkingBudget, 3.x 이후는 thinkingLevel
      thinkingConfig: /^gemini-2\./.test(model) ? { thinkingBudget: thinkingBudget || 512 } : { thinkingLevel: 'low' },
    },
  };

  for (let attempt = 0; attempt < 4; attempt++) {
    const res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    const text = res.getContentText();
    if (code === 200) {
      const data = JSON.parse(text);
      const cand = (data.candidates || [])[0];
      const out = cand && cand.content && (cand.content.parts || []).map(p => p.text || '').join('');
      if (!out) throw new Error('Gemini 응답이 비어 있습니다: ' + (cand && cand.finishReason || text.slice(0, 200)));
      return JSON.parse(out);
    }
    if ((code === 429 || code >= 500) && attempt < 3) {
      Utilities.sleep(8000 * (attempt + 1));
      continue;
    }
    throw new Error(`Gemini ${code}: ${text.slice(0, 300)}`);
  }
  throw new Error('Gemini 호출 실패');
}

/** AI 결과 + 설정(기준 점수·감점 점수) → Jobs 레코드. 등급과 최종 점수는 코드가 결정한다. */
function buildJobRecord_(cfg, item, ai) {
  const s = cfg.settings;
  const strong = Number(s.strong_threshold) || 80;
  const review = Number(s.review_threshold) || 60;
  const minScore = Number(s.min_score) || 0;
  const hardMap = new Map(cfg.hardRules.filter(r => r.enabled).map(r => [r.id, r]));
  const penMap = new Map(cfg.penaltyRules.filter(r => r.enabled).map(r => [r.id, r]));

  const seen = new Set();
  const hardHits = (ai.hard_filter_hits || []).filter(h => hardMap.has(h.rule_id) && !seen.has(h.rule_id) && seen.add(h.rule_id));
  const penHits = (ai.penalty_hits || []).filter(h => penMap.has(h.rule_id) && !seen.has(h.rule_id) && seen.add(h.rule_id));

  const base = clamp_(Math.round(Number(ai.base_score) || 0));
  const deduction = penHits.reduce((sum, h) => sum + penMap.get(h.rule_id).points, 0);
  const score = clamp_(base - deduction);

  const reasons = [];
  hardHits.forEach(h => reasons.push(`[제외] ${hardMap.get(h.rule_id).text} — ${h.evidence}`));
  penHits.forEach(h => reasons.push(`[-${penMap.get(h.rule_id).points}] ${penMap.get(h.rule_id).text} — ${h.evidence}`));

  let grade;
  if (hardHits.length) grade = GRADE.EXCLUDED;
  else if (score < minScore) { grade = GRADE.EXCLUDED; reasons.push(`[제외] 적합도 ${score}점 < 최소 기준 ${minScore}점`); }
  else if (score >= strong) grade = GRADE.STRONG;
  else if (penHits.length) grade = GRADE.COND;
  else if (score >= review) grade = GRADE.REVIEW;
  else grade = GRADE.COND;
  (ai.cautions || []).forEach(c => reasons.push(`[주의] ${c}`));

  const pick = (a, b) => String(a || '').trim() || String(b || '').trim();
  return {
    id: 'J' + hash_(normUrl_(item.url)),
    collectedAt: item.collectedAt || nowStr_(),
    company: pick(item.company, ai.company),
    title: pick(item.title, ai.title),
    location: pick(ai.location, item.location),
    workType: pick(ai.work_type, item.workType),
    deadline: normDeadline_(pick(ai.deadline, item.deadline)),
    grade,
    score,
    summary: (ai.summary || []).slice(0, 3).join('\n'),
    matchPoints: (ai.match_points || []).join('\n'),
    cautions: reasons.join('\n'),
    url: normUrl_(item.url),
    source: item.source,
    salary: String(ai.salary || '').trim(),
    career: String(ai.career || '').trim(),
    shift: String(ai.shift || '').trim(),
    analyzedAt: nowStr_(),
  };
}

// ─── 유틸 ────────────────────────────────────────────────────────────────────
function htmlToText_(html) {
  return decodeEntities_(String(html)
    .replace(/<(script|style|noscript|svg|iframe|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d|\/dt|\/dd|\/table)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

function stripTags_(s) {
  return decodeEntities_(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function decodeEntities_(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

function absUrl_(href, base) {
  href = decodeEntities_(href.trim());
  if (/^https?:\/\//i.test(href)) return href;
  const origin = (base.match(/^https?:\/\/[^/]+/i) || [''])[0];
  if (href.startsWith('//')) return 'https:' + href;
  if (href.startsWith('/')) return origin + href;
  return base.replace(/[^/]*([?#].*)?$/, '') + href;
}

/** 중복 판정용 URL 정규화: 공백 제거, 추적 파라미터·끝 슬래시 제거 */
function normUrl_(u) {
  let s = String(u || '').trim();
  if (!s) return '';
  s = s.replace(/([?&])(utm_[^=&]+|fbclid|gclid|t_ref|t_ref_content|t_ref_area|search_uuid)=[^&#]*/gi, '$1')
    .replace(/&&+/g, '&').replace(/[?&]+(#|$)/, '$1').replace(/\?&+/, '?');
  return s.replace(/\/+$/, '');
}

function normDeadline_(d) {
  d = String(d || '').trim();
  if (/상시|수시|채용\s*시/.test(d)) return '상시';
  const m = d.match(/(20\d{2})\D{1,3}(\d{1,2})\D{1,3}(\d{1,2})/);
  if (m) return `${m[1]}-${('0' + m[2]).slice(-2)}-${('0' + m[3]).slice(-2)}`;
  const md = d.match(/(\d{1,2})\s*[./월]\s*(\d{1,2})/); // 사람인 '~12/20(토)' 형식: 연도 추정
  if (md) {
    const now = new Date();
    let y = now.getFullYear();
    const cand = new Date(y, Number(md[1]) - 1, Number(md[2]));
    if (cand < new Date(now.getTime() - 60 * 86400000)) y++;
    return `${y}-${('0' + md[1]).slice(-2)}-${('0' + md[2]).slice(-2)}`;
  }
  return d;
}

function splitList_(s) {
  return String(s || '').split(/[,\n]/).map(x => x.trim()).filter(Boolean);
}

function clamp_(n) { return Math.max(0, Math.min(100, n)); }

function hash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8)
    .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('').slice(0, 10);
}

function nowStr_() { return Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm'); }

function log_(task, msg) {
  try {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
    if (!sh) return;
    sh.appendRow([nowStr_(), task, String(msg).slice(0, 2000)]);
    if (sh.getLastRow() > 1000) sh.deleteRows(2, 200);
  } catch (e) { /* 로그 실패는 무시 */ }
}

// ─── 수동 테스트용 ────────────────────────────────────────────────────────────
/** 편집기에서 실행: 설정이 프롬프트에 어떻게 들어가는지 + Gemini 연결을 한 건으로 확인 */
function testGeminiOnce() {
  const cfg = readConfig_();
  const ai = analyzeWithGemini_(cfg, {
    url: 'https://example.com/test', company: '테스트화학', title: '유틸리티 설비 엔지니어 (경력 3~6년)',
    location: '경기 화성시', workType: '정규직', deadline: '2099-12-31', source: 'test',
    body: '담당업무: 공조기·냉동기·보일러 등 유틸리티 설비 운영 및 예방보전, PW 정제수 설비 관리\n자격요건: 경력 3년 이상\n우대: 공조냉동기계기사\n근무형태: 주간 상근',
  });
  Logger.log(JSON.stringify(ai, null, 2));
  Logger.log(JSON.stringify(buildJobRecord_(cfg, { url: 'https://example.com/test', source: 'test' }, ai), null, 2));
}
