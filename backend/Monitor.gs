/**
 * ============================================================================
 *  수집 상태 감시 + 메일 알림
 * ============================================================================
 *
 *  수집 상태 (0건 감시)
 *    사이트 구조가 바뀌면 수집기는 오류 없이 '목록 0건'만 돌려준다.
 *    대상마다 실행 결과(목록 건수, 키워드 필터 전)를 기록하고, 0건/실패가
 *    health_zero_runs번 연속되면 대시보드 배너와 알림 메일로 경고한다.
 *    (키워드 필터를 통과한 공고가 0건인 것은 정상이므로 세지 않는다)
 *
 *  메일 알림 (sendDailyDigest, 매일 09·19시)
 *    notify_grades 등급(기본 '강력 추천')의 새 공고 + 수집 경고를 notify_email로 보낸다.
 *    한 번 보낸 공고는 다시 보내지 않는다. 보낼 내용이 없으면 메일을 보내지 않는다.
 *    MailApp은 스크립트 소유자의 Google 계정에서 발송하며, 받는 주소는 어디든(한메일 등) 된다.
 */

const HEALTH_KEY = 'TARGET_HEALTH';
const NOTIFIED_KEY = 'NOTIFIED_IDS';

// ─── 수집 상태 ────────────────────────────────────────────────────────────────
function readHealth_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(HEALTH_KEY) || '{}'); }
  catch (e) { return {}; }
}

/** 대상 1곳의 수집 결과 기록. listCount = 목록에서 읽은 공고 수(필터 전), error = 실패 메시지 */
function recordHealth_(target, listCount, error) {
  if (!target || !target.id) return;
  const lock = LockService.getDocumentLock();
  lock.waitLock(10000);
  try {
    const h = readHealth_();
    let e = h[target.id] || {};
    if (e.url && target.url && e.url !== target.url) e = {}; // URL을 바꾸면 기록 초기화
    const now = nowStr_();
    e.name = target.name || e.name;
    e.url = target.url || e.url;
    e.lastRun = now;
    e.lastCount = listCount;
    e.lastError = String(error || '').slice(0, 200);
    if (error || !listCount) e.zeroStreak = (e.zeroStreak || 0) + 1;
    else { e.zeroStreak = 0; e.lastOkAt = now; }
    h[target.id] = e;
    PropertiesService.getScriptProperties().setProperty(HEALTH_KEY, JSON.stringify(h));
  } finally {
    lock.releaseLock();
  }
}

/** 대시보드용: 켜져 있는 대상별 최근 수집 상태와 경고 여부 */
function healthReport_(cfg) {
  const h = readHealth_();
  const limit = Math.max(1, Number(cfg.settings.health_zero_runs) || 3);
  return cfg.targets.filter(t => t.enabled).map(t => {
    const e = h[t.id] || {};
    return {
      id: t.id, name: t.name, runner: t.runner,
      lastRun: e.lastRun || '', lastCount: e.lastCount ?? null, lastOkAt: e.lastOkAt || '',
      lastError: e.lastError || '', zeroStreak: e.zeroStreak || 0,
      warn: (e.zeroStreak || 0) >= limit,
    };
  });
}

const DUE_SOON_DAYS = 3; // 마감 임박으로 알릴 기준 (D-3 이내)

// ─── 메일 알림 ────────────────────────────────────────────────────────────────
/** 시간 트리거(09·19시): 새 추천 공고·수집 경고가 있을 때만 메일 발송 */
function sendDailyDigest() {
  const r = sendDigest_(false);
  log_('digest', r.message);
}

/**
 * @param {boolean} isTest true면 새 소식이 없어도 현재 상위 공고로 테스트 메일을 보내고 '보냄' 기록은 남기지 않는다
 */
function sendDigest_(isTest) {
  const cfg = readConfig_();
  const to = splitList_(cfg.settings.notify_email).join(',');
  if (!to) return { sent: false, message: '알림 메일 주소가 비어 있어 보내지 않았습니다.' };

  const props = PropertiesService.getScriptProperties();
  const grades = splitList_(cfg.settings.notify_grades || '강력 추천');
  let notified;
  try { notified = JSON.parse(props.getProperty(NOTIFIED_KEY) || '[]'); } catch (e) { notified = []; }
  const sentSet = new Set(notified);

  const blocked = blockedKeys_(cfg);
  const visible = readJobs_().filter(j => j.status !== '숨김' && !blocked.has(companyKey_(j.company)));
  const all = visible.filter(j => grades.includes(j.grade) && !isClosed_(j.deadline));
  const today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  // 마감 임박 관심 공고는 하루 한 번 알린다
  const due = !isTest && props.getProperty('LAST_DUE_MAIL') === today ? [] : visible
    .filter(j => j.status === '관심')
    .map(j => ({ job: j, days: daysLeft_(j.deadline, today) }))
    .filter(x => x.days !== null && x.days >= 0 && x.days <= DUE_SOON_DAYS)
    .sort((a, b) => a.days - b.days);
  let jobs = all.filter(j => !sentSet.has(j.id));
  if (isTest && !jobs.length) jobs = all.slice();
  jobs.sort((a, b) => b.score - a.score);
  if (isTest) jobs = jobs.slice(0, 5);

  const warnings = healthReport_(cfg).filter(x => x.warn);
  if (!isTest && !jobs.length && !warnings.length && !due.length) return { sent: false, message: '새 추천 공고·경고가 없어 메일을 보내지 않았습니다.' };
  if (!isTest && !jobs.length && !due.length && props.getProperty('LAST_WARN_MAIL') === today) {
    return { sent: false, message: '수집 경고만 있고 오늘 이미 알렸으므로 보내지 않았습니다.' };
  }

  const quota = MailApp.getRemainingDailyQuota();
  if (quota < 1) return { sent: false, message: '오늘 메일 발송 한도를 다 썼습니다.' };

  // 제목·보낸사람에는 '채용/추천/공고' 같은 단어를 넣지 않는다 (받은편지함에서 눈에 덜 띄게)
  const parts = [];
  if (jobs.length || (!warnings.length && !due.length)) parts.push(`${jobs.length}건`);
  if (due.length) parts.push(`임박 ${due.length}건`);
  if (warnings.length) parts.push(`점검 ${warnings.length}곳`);
  const subject = (isTest ? '[테스트] ' : '') + `[일일 브리핑] ${today} 정기 리포트 (${parts.join(' · ')})`;
  MailApp.sendEmail({
    to,
    subject,
    htmlBody: digestHtml_(cfg, jobs, warnings, isTest, due),
    name: '일일 브리핑',
  });

  if (!isTest && warnings.length) props.setProperty('LAST_WARN_MAIL', today);
  if (!isTest && due.length) props.setProperty('LAST_DUE_MAIL', today);
  if (!isTest && jobs.length) {
    const merged = notified.concat(jobs.map(j => j.id)).slice(-1500); // 속성 크기 한도 대비 최근 것만 유지
    props.setProperty(NOTIFIED_KEY, JSON.stringify(merged));
  }
  return { sent: true, message: `${to}로 메일을 보냈습니다 (공고 ${jobs.length}건, 마감 임박 ${due.length}건, 경고 ${warnings.length}곳).` };
}

function isClosed_(deadline) {
  const m = String(deadline || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return false;
  return `${m[1]}-${m[2]}-${m[3]}` < Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
}

/** 마감까지 남은 날 (오늘 = 0). 날짜 형식이 아니면 null */
function daysLeft_(deadline, today) {
  const m = String(deadline || '').match(/^\d{4}-\d{2}-\d{2}/);
  return m ? Math.round((Date.parse(m[0]) - Date.parse(today)) / 86400000) : null;
}

function digestHtml_(cfg, jobs, warnings, isTest, due) {
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const dash = String(cfg.settings.dashboard_url || '').trim();
  const out = ['<div style="font-family:Apple SD Gothic Neo,Malgun Gothic,sans-serif;max-width:680px;color:#1b1f27">'];
  if (isTest) out.push('<p style="background:#edf2ff;padding:8px 12px;border-radius:8px">테스트 메일입니다. 실제 알림은 새 공고가 있을 때만 갑니다.</p>');

  if (warnings.length) {
    out.push('<div style="background:#fff4e0;border:1px solid #f0c36d;border-radius:10px;padding:12px 16px;margin:12px 0">',
      '<b>⚠ 수집 이상</b><ul style="margin:6px 0 0;padding-left:18px">');
    warnings.forEach(w => out.push(`<li>${esc(w.name)}: ${w.zeroStreak}회 연속 ${w.lastError ? '실패' : '목록 0건'}` +
      `${w.lastOkAt ? ` (마지막 정상 ${esc(w.lastOkAt)})` : ''}${w.lastError ? ` — ${esc(w.lastError)}` : ''}</li>`));
    out.push('</ul><div style="font-size:12px;color:#6b7280;margin-top:6px">사이트 구조나 주소가 바뀌었을 수 있습니다. 해당 수집 모듈을 확인하세요.</div></div>');
  }

  if (due && due.length) {
    out.push('<div style="background:#fdebf1;border-radius:10px;padding:12px 16px;margin:12px 0">',
      '<b>⏰ 마감 임박 (관심 공고)</b><ul style="margin:6px 0 0;padding-left:18px">');
    due.forEach(x => out.push(`<li>${x.days === 0 ? '오늘 마감' : 'D-' + x.days} · ${esc(x.job.company)} — ` +
      `<a href="${esc(/^https?:\/\//.test(x.job.url) ? x.job.url : '#')}">${esc(x.job.title)}</a></li>`));
    out.push('</ul></div>');
  }

  if (jobs.length) {
    jobs.forEach(j => {
      const badges = String(j.cautions || '').split('\n').filter(l => /^\[-\d+\]/.test(l))
        .map(l => `<span style="background:#fff4e0;color:#c77700;border-radius:999px;padding:1px 8px;font-size:12px;margin-right:4px">⚠ ${esc(l.replace(/\s+—.*$/, ''))}</span>`).join('');
      const summary = String(j.summary || '').split('\n').filter(Boolean).map(l => `<li>${esc(l)}</li>`).join('');
      const url = /^https?:\/\//.test(j.url) ? j.url : '#';
      out.push(
        '<div style="border:1px solid #e5e7eb;border-radius:12px;padding:14px 16px;margin:10px 0">',
        `<div style="font-size:12px;color:#0f9d58;font-weight:700">${esc(j.grade)} · ${j.score}점` +
          `${j.deadline ? ` · 마감 ${esc(j.deadline)}` : ''}</div>`,
        `<div style="font-size:16px;font-weight:700;margin:4px 0"><a href="${esc(url)}" style="color:#1b1f27">${esc(j.title)}</a></div>`,
        `<div style="font-size:13px;color:#6b7280">${esc(j.company)}${j.location ? ' · ' + esc(j.location) : ''}${j.workType ? ' · ' + esc(j.workType) : ''}</div>`,
        summary ? `<ol style="font-size:14px;margin:8px 0 0;padding-left:20px">${summary}</ol>` : '',
        badges ? `<div style="margin-top:8px">${badges}</div>` : '',
        '</div>');
    });
  } else {
    out.push('<p>새 추천 공고는 없습니다.</p>');
  }
  if (dash) out.push(`<p style="margin-top:16px"><a href="${esc(dash)}" style="color:#3b5bdb">대시보드에서 전체 보기 →</a></p>`);
  out.push('</div>');
  return out.join('');
}

// ─── 실행 진행 상태 (대시보드 진행 표시용) ───────────────────────────────────
/**
 * RUN_STATUS (스크립트 속성, JSON)
 *   state   : scheduled(시작 대기) | collecting(수집 중) | analyzing(AI 분석 중)
 *             | continuing(시간 한도로 끊고 1분 뒤 이어서) | done(완료) | error(오류)
 *   kind    : manual(지금 수집 버튼) | auto(정기 실행) | queue(대기열 분석) | collector(Python 수집기 수신)
 *   message : 화면에 보여 줄 한 줄
 *   step/steps : 수집 대상 진행 (1/2)
 *   done/total : 분석 진행 (이번 실행 구간 기준)
 *   collected, analyzed, merged, failed, remaining : 누적 결과 (이어서 실행돼도 합산)
 *   requestedAt/startedAt/updatedAt/finishedAt : 밀리초 타임스탬프
 */
const RUN_KEY = 'RUN_STATUS';
const RUN_ACTIVE = ['scheduled', 'collecting', 'analyzing', 'continuing', 'collector'];
const RUN_STALE_MS = 8 * 60 * 1000;        // 실행 중 표시가 이만큼 갱신되지 않으면 중단된 것으로 본다
const COLLECTOR_STALE_MS = 35 * 60 * 1000; // GitHub 수집기 기다림의 한도 (workflow timeout 30분 + 여유)

function readRun_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(RUN_KEY) || '{}'); }
  catch (e) { return {}; }
}

function setRun_(patch, reset) {
  try {
    const cur = reset ? {} : readRun_();
    const next = Object.assign(cur, patch, { updatedAt: Date.now() });
    PropertiesService.getScriptProperties().setProperty(RUN_KEY, JSON.stringify(next));
    return next;
  } catch (e) { return null; } // 상태 기록 실패가 수집·분석을 막지 않게
}

/** 화면에 내보낼 상태 (오래 갱신 안 된 '실행 중'은 중단으로 표시) */
function runStatus_() {
  let r = readRun_();
  if (r.collector === 'running') r = checkCollectorRun_(r) || r;
  if (r.state === 'collector' && Date.now() - (r.updatedAt || 0) > COLLECTOR_STALE_MS) {
    r.state = 'error';
    r.message = 'GitHub 수집기 응답이 없습니다. Actions 탭에서 실행 기록을 확인하세요.';
  } else if (RUN_ACTIVE.includes(r.state) && !['scheduled', 'collector'].includes(r.state) && Date.now() - (r.updatedAt || 0) > RUN_STALE_MS) {
    r.state = 'error';
    r.message = '실행이 응답 없이 멈췄습니다 (시간 초과로 추정). Log 시트를 확인하세요.';
  }
  r.active = RUN_ACTIVE.includes(r.state);
  r.now = Date.now();
  return r;
}

function isRunActive_() {
  const r = runStatus_();
  return r.active && !(r.state === 'scheduled' && Date.now() - (r.requestedAt || 0) > RUN_STALE_MS);
}

// ─── GitHub 수집기 (사람인·잡코리아·현대차·기아) 원격 실행 ────────────────────
/**
 * 스크립트 속성
 *   GH_TOKEN    GitHub fine-grained 토큰 (이 저장소만, 권한 Actions: Read and write). 없으면 GitHub 수집기는 건너뜀
 *   GH_REPO     'owner/repo' (기본 sunghoon-kkim/job)
 *   GH_WORKFLOW 워크플로 파일 이름 (기본 collect.yml)
 */
const GH_DEFAULT_REPO = 'sunghoon-kkim/job';

function ghConf_() {
  const p = PropertiesService.getScriptProperties();
  // 'https://github.com/owner/repo(.git)' 처럼 주소째 넣어도 owner/repo만 남긴다
  const repo = String(p.getProperty('GH_REPO') || GH_DEFAULT_REPO).trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const workflow = String(p.getProperty('GH_WORKFLOW') || 'collect.yml').trim().replace(/^.*\//, '');
  return {
    token: String(p.getProperty('GH_TOKEN') || '').replace(/\s+/g, ''), // 복사할 때 섞인 줄바꿈·공백 제거
    repo, workflow,
    problem: !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? `GH_REPO 값이 'owner/repo' 형식이 아님: "${repo.slice(0, 60)}"`
      : !/^[A-Za-z0-9_.-]+\.ya?ml$/.test(workflow) ? `GH_WORKFLOW 값이 워크플로 파일 이름이 아님: "${workflow.slice(0, 60)}"` : '',
  };
}

function ghApi_(path, method, payload) {
  const g = ghConf_();
  if (g.problem) throw new Error(g.problem);
  const res = UrlFetchApp.fetch(`https://api.github.com/repos/${g.repo}${path}`, {
    method: method || 'get',
    muteHttpExceptions: true,
    contentType: 'application/json',
    payload: payload ? JSON.stringify(payload) : undefined,
    headers: { Authorization: 'Bearer ' + g.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  return { code: res.getResponseCode(), text: res.getContentText() };
}

/** workflow_dispatch 로 수집기 실행. 반환 { ok, error } (토큰이 없으면 둘 다 비어 있음 = 건너뜀) */
function dispatchCollector_() {
  const g = ghConf_();
  if (!g.token) return { ok: false, error: '' };
  if (g.problem) { log_('github 오류', g.problem); return { ok: false, error: g.problem }; }
  try {
    let r;
    try {
      r = ghApi_(`/actions/workflows/${encodeURIComponent(g.workflow)}/dispatches`, 'post', { ref: 'main' });
    } catch (e) { // Google 쪽 일시적인 연결 오류('사용할 수 없는 주소' 등)는 한 번 더 시도
      Utilities.sleep(2000);
      r = ghApi_(`/actions/workflows/${encodeURIComponent(g.workflow)}/dispatches`, 'post', { ref: 'main' });
    }
    if (r.code === 204) return { ok: true };
    const hint = r.code === 401 ? '토큰이 틀렸거나 만료됨'
      : r.code === 403 ? '토큰에 Actions 쓰기 권한이 없음'
      : r.code === 404 ? `저장소(${g.repo})나 워크플로(${g.workflow})를 찾을 수 없음 — 토큰의 저장소 접근 범위 확인`
      : r.code === 422 ? '워크플로에 workflow_dispatch가 없거나 main 브랜치가 없음' : `HTTP ${r.code}`;
    log_('github 오류', `수집기 실행 요청 실패: ${hint} · ${r.text.slice(0, 200)}`);
    return { ok: false, error: hint };
  } catch (e) {
    const msg = String(e && e.message || e);
    log_('github 오류', `수집기 실행 요청 실패 (저장소 ${g.repo}, 워크플로 ${g.workflow}): ${msg.slice(0, 400)}`);
    return { ok: false, error: msg.slice(0, 200) };
  }
}

/** GitHub 실행 상태 확인 (30초에 한 번). 실패·종료를 알아채 기다림을 끝낸다 */
function checkCollectorRun_(r) {
  const g = ghConf_();
  if (!g.token || Date.now() - ((r.gh && r.gh.checkedAt) || 0) < 30000) return null;
  try {
    let run = null;
    if (r.ghRunId) { // 수집기가 시작 알림에 보낸 실행 ID → 정확히 그 실행만 본다
      const res = ghApi_(`/actions/runs/${encodeURIComponent(r.ghRunId)}`);
      if (res.code !== 200) return null;
      run = JSON.parse(res.text);
    } else {         // 버튼으로 실행을 요청했지만 아직 시작 알림이 오기 전 → 요청 이후 만들어진 실행
      const res = ghApi_(`/actions/workflows/${encodeURIComponent(g.workflow)}/runs?event=workflow_dispatch&per_page=3`);
      if (res.code !== 200) return null;
      const since = (r.ghRequestedAt || r.requestedAt || 0) - 60000;
      run = (JSON.parse(res.text).workflow_runs || []).find(w => Date.parse(w.created_at) >= since) || null;
    }
    const gh = run
      ? { checkedAt: Date.now(), status: run.status, conclusion: run.conclusion || '', url: run.html_url }
      : { checkedAt: Date.now(), status: 'requested', conclusion: '', url: '' };
    const patch = { gh };
    if (run && run.status === 'completed') {
      // 정상 종료면 보통 report가 먼저 와서 collector가 done이 된다. 여기까지 왔으면 보고 없이 끝난 것
      patch.collector = run.conclusion === 'success' ? 'done' : 'failed';
    } else if (r.state === 'collector') {
      patch.message = collectorMessage_(Object.assign({}, r, { gh }));
    }
    const next = setRun_(patch);
    if (patch.collector && next.state === 'collector' && queueStats_().pending === 0) {
      finishRun_({ remaining: 0 });
      return readRun_();
    }
    return next;
  } catch (e) { return null; }
}

function collectorMessage_(r) {
  const st = r.gh && r.gh.status;
  const phase = st === 'in_progress' || (!st && r.ghRunId) ? '수집 중' // 시작 알림이 왔으면 이미 수집 중
    : st === 'queued' || st === 'requested' || !st ? '시작 대기 중' : '마무리 중';
  const got = r.collected ? ` · 지금까지 새 공고 ${r.collected}건` : '';
  return `GitHub 수집기 ${phase} (사람인·잡코리아·현대차·기아, 보통 3~8분)${got}`;
}

/** 수집기 시작 알림 (정기 실행일 때도 진행 표시가 나오게) */
function collectorStarted_(runId) {
  const cur = readRun_();
  const ghRunId = runId ? String(runId) : '';
  if (RUN_ACTIVE.includes(cur.state)) {
    const patch = { collector: 'running', ghRunId, ghRequestedAt: cur.ghRequestedAt || Date.now(), gh: null };
    if (cur.state === 'collector') patch.message = collectorMessage_(Object.assign({}, cur, patch));
    setRun_(patch);
    return;
  }
  setRun_({ state: 'collector', kind: 'collector', requestedAt: Date.now(), startedAt: Date.now(), collector: 'running',
    ghRunId, ghRequestedAt: Date.now(), collected: 0, analyzed: 0, merged: 0, failed: 0, message: 'GitHub 수집기 수집 중' }, true);
}

/** 수집기 종료 보고 (report). 분석할 것이 남아 있으면 processQueue가 마무리한다 */
function collectorFinished_(error) {
  const cur = readRun_();
  if (cur.collector !== 'running') return;
  setRun_({ collector: error ? 'failed' : 'done' });
  if (cur.state === 'collector' && queueStats_().pending === 0) finishRun_({ remaining: 0 });
}
