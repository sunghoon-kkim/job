/* 채용공고 AI 추천 대시보드 — 프론트엔드 (GitHub Pages 정적 사이트) */
(() => {
  'use strict';

  const LS_URL = 'jobdash.apiUrl';
  const LS_TOKEN = 'jobdash.token';
  const LS_VIEW = 'jobdash.view';
  const GRADE_CLASS = { '강력 추천': 'g-strong', '검토 추천': 'g-review', '조건부/감점': 'g-cond', '제외됨': 'g-excl' };
  const STATUS_DEFAULT = '미확인';
  // 서버(Collectors.gs)가 parsers를 보내 주지 않을 때(데모 등) 쓰는 기본 목록
  const DEFAULT_PARSERS = [
    { id: 'saramin', label: '사람인', runners: ['gas', 'python', 'browser'] },
    { id: 'jobkorea', label: '잡코리아', runners: ['gas', 'python', 'browser'] },
    { id: 'samsung', label: '삼성채용', runners: ['gas', 'python', 'browser'] },
    { id: 'hyundai_kia', label: '현대차·기아', runners: ['browser'] },
    { id: 'generic', label: '일반 (키워드 링크)', runners: ['gas', 'python', 'browser'] },
  ];
  const PARSER_HOSTS = { saramin: /saramin\.co\.kr/i, jobkorea: /jobkorea\.co\.kr/i, samsung: /samsungcareers\.com/i, hyundai_kia: /talent\.hyundai\.com|career\.kia\.com/i };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const state = {
    jobs: [],
    config: null,
    queue: null,
    health: [],
    run: null,      // 서버 실행 상태 (수집·분석 진행)
    pollTimer: null,
    serverTime: '',
    demo: false,
    tab: 'all',
    memoDrafts: {},
    draft: null, // 설정 모달 편집본
  };

  // ── API ──────────────────────────────────────────────────────────────────
  const apiUrl = () => (localStorage.getItem(LS_URL) || (window.APP_CONFIG || {}).API_URL || '').trim();
  const apiToken = () => localStorage.getItem(LS_TOKEN) || '';
  const LS_CACHE = 'jobdash.cache'; // 마지막으로 받은 공고 목록 (다음에 열 때 먼저 보여 주기용, 설정은 담지 않음)

  function saveCache(data) {
    try {
      localStorage.setItem(LS_CACHE, JSON.stringify({
        url: apiUrl(), savedAt: Date.now(), jobs: data.jobs || [], health: data.health || [], serverTime: data.serverTime,
        settings: data.config ? { regions: data.config.settings.regions, blocked_companies: data.config.settings.blocked_companies } : {}, // 목록 필터용 최소 정보
      }));
    } catch { /* 저장 공간 부족 등은 무시 */ }
  }
  function loadCache() {
    try {
      const c = JSON.parse(localStorage.getItem(LS_CACHE) || 'null');
      return c && c.url === apiUrl() ? c : null;
    } catch { return null; }
  }

  async function apiGet(action) {
    const u = new URL(apiUrl());
    if (action) u.searchParams.set('action', action);
    if (apiToken()) u.searchParams.set('token', apiToken());
    u.searchParams.set('_', Date.now());
    const res = await fetch(u, { redirect: 'follow' });
    return unwrap(res);
  }

  async function apiPost(action, data = {}) {
    if (state.demo) return demoPost(action, data);
    // text/plain 으로 보내야 CORS preflight 없이 Apps Script에 도달한다
    const res = await fetch(apiUrl(), {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, token: apiToken(), ...data }),
    });
    return unwrap(res);
  }

  async function unwrap(res) {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let body;
    try { body = await res.json(); } catch {
      throw new Error('JSON 응답이 아닙니다. 웹앱 배포 시 액세스 권한이 "모든 사용자"인지 확인하세요.');
    }
    if (!body.ok) throw new Error(body.error || '알 수 없는 오류');
    return body;
  }

  // ── 데이터 불러오기 ───────────────────────────────────────────────────────
  async function load({ quiet = false } = {}) {
    if (!apiUrl()) {
      state.demo = true;
      Object.assign(state, demoData());
      showHealthBanner();
      showBanner('데모 모드: 샘플 데이터를 보여주고 있습니다. <code>config.js</code>의 <code>API_URL</code>에 Apps Script 웹앱 URL을 넣으면 실제 데이터와 연동됩니다.');
      render();
      return;
    }
    state.demo = false;
    state.loading = true;
    if (!quiet) setSync(state.fromCache ? `저장된 화면 표시 중 · 새로 불러오는 중…` : '불러오는 중… (처음엔 10초쯤 걸릴 수 있어요)');
    try {
      const data = await apiGet();
      state.fromCache = false;
      saveCache(data);
      state.jobs = data.jobs || [];
      state.config = data.config;
      state.queue = data.queue;
      state.health = data.health || [];
      setRun(data.run);
      state.serverTime = data.serverTime;
      hideBanner();
      showHealthBanner();
      render();
      state.loading = false;
      refreshPlaceholderSettings();
    } catch (err) {
      state.loading = false;
      refreshPlaceholderSettings();
      setSync('연결 실패');
      showBanner(`데이터를 불러오지 못했습니다: ${escapeHtml(err.message)}<br>웹앱 URL·API 토큰은 [⚙ 조건 설정 ▸ 연결]에서 확인할 수 있습니다.`, true);
      render();
    }
  }

  // ── 유틸 ─────────────────────────────────────────────────────────────────
  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  const lines = s => String(s || '').split('\n').map(x => x.trim()).filter(Boolean);
  const splitList = s => String(s || '').split(/[,\n]/).map(x => x.trim()).filter(Boolean);
  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function daysLeft(deadline) {
    const m = String(deadline || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    const end = new Date(+m[1], +m[2] - 1, +m[3]);
    const now = new Date(); now.setHours(0, 0, 0, 0);
    return Math.round((end - now) / 86400000);
  }
  function regionOf(loc) {
    const t = String(loc || '').replace(/[,·/].*$/, '').split(/\s+/).filter(Boolean);
    return t.slice(0, 2).join(' ');
  }
  function safeUrl(u) { return /^https?:\/\//i.test(u || '') ? u : '#'; }

  function toast(msg, isError = false) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.toggle('error', isError);
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, isError ? 5000 : 2600);
  }
  function showBanner(html, isError = false) {
    const b = $('#banner');
    b.innerHTML = html; // 호출부에서 escapeHtml 처리된 내용만 전달
    b.classList.toggle('error', isError);
    b.hidden = false;
  }
  function hideBanner() { $('#banner').hidden = true; }

  /** 수집 이상(목록 0건·실패가 연속) 대상이 있으면 상단 경고 */
  function showHealthBanner() {
    const warn = (state.health || []).filter(h => h.warn);
    const box = $('#healthBanner');
    if (!warn.length) { box.hidden = true; return; }
    box.replaceChildren();
    const title = document.createElement('b');
    title.textContent = `⚠ 수집 이상 ${warn.length}곳 — 사이트 구조나 주소가 바뀌었을 수 있습니다.`;
    const ul = document.createElement('ul');
    warn.forEach(h => ul.append(li(`${h.name}: ${h.zeroStreak}회 연속 ${h.lastError ? '실패 (' + h.lastError + ')' : '목록 0건'}`
      + (h.lastOkAt ? ` · 마지막 정상 ${h.lastOkAt}` : ' · 정상 수집 기록 없음'))));
    box.append(title, ul);
    box.hidden = false;
  }
  function setSync(text) { $('#syncInfo').textContent = text; }

  // ── 렌더링 ───────────────────────────────────────────────────────────────
  function render() {
    const jobs = state.jobs;
    const today = todayStr();
    $('#statToday').textContent = jobs.filter(j => String(j.collectedAt).startsWith(today)).length;
    $('#statStrong').textContent = jobs.filter(j => j.grade === '강력 추천' && j.status !== '숨김' && !isBlocked(j)).length;
    $('#statLiked').textContent = jobs.filter(j => j.status === '관심').length;
    $('#statApplied').textContent = jobs.filter(j => j.status === '지원완료').length;

    if (state.demo) setSync('데모 모드');
    else if (state.serverTime) {
      const q = state.queue && state.queue.pending ? ` · 분석 대기 ${state.queue.pending}건` : '';
      setSync(`동기화 ${state.serverTime}${q}`);
    }

    renderRegionOptions();
    renderDueSoon();
    const base = applyFilters(jobs, { ignoreTab: true });
    $$('#tabs button').forEach(b => {
      const t = b.dataset.tab;
      b.classList.toggle('active', t === state.tab);
      $('.count', b).textContent = base.filter(j => inTab(j, t)).length;
    });

    const list = sortJobs(applyFilters(jobs));
    const box = $('#list');
    box.replaceChildren(...list.map(cardFor));
    $('#empty').hidden = list.length > 0;
  }

  const statusLabel = s => (s === '숨김' ? '제외' : s);

  // 회사 이름 비교 (Code.gs의 companyKey_와 같은 규칙)
  const companyKey = s => String(s || '').toLowerCase()
    .replace(/\(주\)|㈜|주식회사|\(유\)|유한회사|\(재\)|재단법인|\(사\)|사단법인/g, '')
    .replace(/[^0-9a-z가-힣]/g, '');
  const blockedText = () => String(state.config?.settings?.blocked_companies ?? state.cachedBlocked ?? '');
  const isBlocked = j => {
    const key = companyKey(j.company);
    return !!key && blockedText().split('\n').some(n => companyKey(n) === key);
  };

  function inTab(j, tab) {
    // 직접 제외한 공고(상태 '숨김')는 등급과 상관없이 '제외된 공고' 탭에만 보인다
    const excluded = j.grade === '제외됨' || j.status === '숨김' || isBlocked(j);
    if (tab === '제외됨') return excluded;
    return !excluded && (tab === 'all' || j.grade === tab);
  }

  function applyFilters(jobs, { ignoreTab = false } = {}) {
    const q = $('#search').value.trim().toLowerCase();
    const region = $('#region').value;
    const status = $('#statusFilter').value;
    const hideClosed = $('#hideClosed').checked;
    const preferred = splitList(state.config?.settings?.regions ?? state.cachedRegions);
    const minSize = Number($('#size').value) || 0;
    return jobs.filter(j => {
      if (minSize && j.employees && j.employees < minSize) return false; // 직원수를 모르는 곳은 남긴다
      if (!ignoreTab && !inTab(j, state.tab)) return false;
      if (status && (j.status || STATUS_DEFAULT) !== status) return false;
      if (hideClosed) { const d = daysLeft(j.deadline); if (d !== null && d < 0) return false; }
      if (region === '__preferred') { if (!preferred.some(p => String(j.location).includes(p))) return false; }
      else if (region && regionOf(j.location) !== region) return false;
      if (q && ![j.company, j.title, j.summary, j.location, j.matchPoints, j.salary, j.career, j.memo].join(' ').toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function sortJobs(list) {
    const mode = $('#sort').value;
    const dkey = j => { const d = daysLeft(j.deadline); return d === null ? 9999 : (d < 0 ? 10000 - d : d); };
    return list.slice().sort((a, b) => {
      if (mode === 'deadline') return dkey(a) - dkey(b) || b.score - a.score;
      if (mode === 'recent') return String(b.collectedAt).localeCompare(String(a.collectedAt)) || b.score - a.score;
      return b.score - a.score || dkey(a) - dkey(b);
    });
  }

  /** 필터·탭과 상관없이 D-3 이내 관심 공고를 맨 위에 */
  function renderDueSoon() {
    const due = state.jobs
      .filter(j => j.status === '관심' && !isBlocked(j))
      .map(j => ({ j, d: daysLeft(j.deadline) }))
      .filter(x => x.d !== null && x.d >= 0 && x.d <= 3)
      .sort((a, b) => a.d - b.d);
    const box = $('#dueSoon');
    box.hidden = !due.length;
    $('ul', box).replaceChildren(...due.map(({ j, d }) => {
      const item = li(`${d === 0 ? 'D-DAY' : `D-${d}`} · ${j.company || '기업명 미상'} — `);
      const a = document.createElement('a');
      a.href = safeUrl(j.url);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = j.title || '(제목 없음)';
      item.append(a);
      return item;
    }));
  }

  function setupMemo(node, j) {
    const box = $('.memo', node);
    const input = $('textarea', box);
    const draft = state.memoDrafts[j.id];
    const first = lines(j.memo)[0];
    $('summary', box).textContent = first ? `📝 ${first}` : '📝 메모 추가';
    input.value = draft ?? j.memo ?? '';
    box.open = draft !== undefined; // 저장 전 내용은 화면이 다시 그려져도 유지
    input.addEventListener('input', () => { state.memoDrafts[j.id] = input.value; });
    $('[data-memo]', box).addEventListener('click', () => saveMemo(j, input.value.trim()));
  }

  async function saveMemo(job, memo) {
    try {
      await apiPost('saveMemo', { id: job.id, memo });
      job.memo = memo;
      delete state.memoDrafts[job.id];
      render();
      toast('메모를 저장했습니다.');
    } catch (err) {
      toast(`메모 저장 실패: ${err.message}`, true);
    }
  }

  async function toggleBlock(job) {
    if (!state.config) { toast('설정을 불러온 뒤에 눌러 주세요.', true); return; }
    const blocked = !isBlocked(job);
    const key = companyKey(job.company);
    const prev = state.config.settings.blocked_companies || '';
    const names = prev.split('\n').filter(n => n.trim() && companyKey(n) !== key);
    if (blocked) names.push(job.company);
    state.config.settings.blocked_companies = names.join('\n'); // 낙관적 업데이트
    render();
    try {
      await apiPost('blockCompany', { company: job.company, blocked });
      toast(blocked ? `'${job.company}' 공고를 모두 제외합니다. (제외된 공고 탭에서 해제)` : `'${job.company}' 차단을 해제했습니다.`);
    } catch (err) {
      state.config.settings.blocked_companies = prev;
      render();
      toast(`회사 차단 저장 실패: ${err.message}`, true);
    }
  }

  function renderRegionOptions() {
    const sel = $('#region');
    const cur = sel.value;
    const regions = [...new Set(state.jobs.map(j => regionOf(j.location)).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ko'));
    const fixed = $$('option', sel).slice(0, 2);
    sel.replaceChildren(...fixed, ...regions.map(r => new Option(r, r)));
    sel.value = [...sel.options].some(o => o.value === cur) ? cur : '';
  }

  function cardFor(j) {
    const node = $('#jobCardTpl').content.firstElementChild.cloneNode(true);
    node.dataset.id = j.id;
    node.classList.add(GRADE_CLASS[j.grade] || 'g-excl');
    if (j.status === '숨김') node.classList.add('is-hidden');
    if (j.grade === '제외됨') node.classList.add('is-excluded');

    $('.score', node).textContent = j.score;
    $('.grade', node).textContent = j.grade || '분석 전';
    $('.new-badge', node).hidden = !String(j.collectedAt).startsWith(todayStr());

    const dd = $('.dday', node);
    const d = daysLeft(j.deadline);
    if (j.deadline === '상시') dd.textContent = '상시채용';
    else if (d === null) dd.textContent = j.deadline ? `마감 ${j.deadline}` : '마감일 미상';
    else if (d < 0) { dd.textContent = `마감됨 (${j.deadline})`; dd.classList.add('closed'); }
    else { dd.textContent = d === 0 ? 'D-DAY' : `D-${d}`; dd.title = j.deadline; if (d <= 3) dd.classList.add('soon'); }

    if (j.status && j.status !== STATUS_DEFAULT) {
      const chip = $('.status-chip', node);
      chip.textContent = statusLabel(j.status);
      chip.hidden = false;
    }

    const a = $('.job-title a', node);
    a.textContent = j.title || '(제목 없음)';
    a.href = safeUrl(j.url);

    $('.job-company', node).textContent = j.company || '기업명 미상';

    // 핵심 정보: 위치·연봉은 항상 보이고, 나머지는 값이 있을 때만
    $('.facts', node).append(...[
      [`📍 ${j.location || '위치 정보 없음'}`, !j.location],
      [`💰 ${j.salary || '연봉 정보 없음'}`, !j.salary],
      [j.employees ? `👥 ${j.employees.toLocaleString('ko-KR')}명${j.companyType ? ` · ${j.companyType}` : ''}` : '👥 직원수 정보 없음', !j.employees],
      j.career ? [`🎯 ${j.career}`] : null,
      j.workType ? [`💼 ${j.workType}`] : null,
      j.shift && !String(j.workType).includes(j.shift) ? [`🕘 ${j.shift}`] : null,
    ].filter(Boolean).map(([text, none]) => {
      const e = document.createElement('span');
      e.className = 'fact' + (none ? ' none' : '');
      e.textContent = text;
      return e;
    }));
    $('.job-meta', node).textContent = j.source ? `출처 ${j.source}` : '';

    $('.summary', node).append(...lines(j.summary).map(t => li(t)));

    const reasons = lines(j.cautions);
    const pens = $('.penalties', node);
    reasons.forEach(r => {
      const m = r.match(/^\[(제외|-\d+)\]\s*(.*?)(?:\s+—\s+(.*))?$/);
      if (!m) return;
      const b = document.createElement('span');
      b.className = 'pen' + (m[1] === '제외' ? ' hard' : '');
      b.textContent = m[1] === '제외' ? `⛔ ${m[2]}` : `⚠ ${m[1]} ${m[2]}`;
      if (m[3]) b.title = m[3];
      pens.append(b);
    });

    const dups = lines(j.duplicates).map(l => { const [src, ...rest] = l.split('|'); return { src, url: rest.join('|') }; });
    if (dups.length) {
      const box = $('.dups', node);
      box.append('다른 사이트에도 게시: ');
      dups.forEach((d, i) => {
        const a = document.createElement('a');
        a.href = safeUrl(d.url);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = d.src || '링크';
        box.append(...(i ? [' · ', a] : [a]));
      });
      box.hidden = false;
    }

    const match = lines(j.matchPoints);
    if (match.length) {
      const top = $('.top-match', node);
      top.textContent = `✓ ${match[0]}`;
      top.hidden = false;
    }
    $('.match', node).append(...(match.length ? match.map(t => li(t)) : [li('—')]));
    $('.reasons', node).append(...(reasons.length ? reasons.map(t => li(t)) : [li('없음')]));

    $$('.act[data-status]', node).forEach(btn => {
      btn.classList.toggle('on', j.status === btn.dataset.status);
      if (btn.dataset.status === '숨김' && j.status === '숨김') btn.textContent = '↩ 되돌리기';
      btn.addEventListener('click', () => setStatus(j, j.status === btn.dataset.status ? STATUS_DEFAULT : btn.dataset.status));
    });
    setupMemo(node, j);
    const block = $('.act[data-block]', node);
    block.hidden = !companyKey(j.company);
    if (isBlocked(j)) {
      block.textContent = '차단 해제';
      block.classList.add('on');
      const chip = $('.status-chip', node);
      chip.textContent = '회사 차단';
      chip.hidden = false;
    }
    block.addEventListener('click', () => toggleBlock(j));
    $('.act[data-reanalyze]', node).addEventListener('click', () => reanalyze([j.id]));
    return node;
  }

  function li(text) { const e = document.createElement('li'); e.textContent = text; return e; }

  // ── 액션 ─────────────────────────────────────────────────────────────────
  async function setStatus(job, status) {
    const prev = job.status;
    job.status = status; // 낙관적 업데이트
    render();
    try {
      await apiPost('updateStatus', { id: job.id, status });
      toast(`'${job.title}' → ${statusLabel(status)}`);
    } catch (err) {
      job.status = prev;
      render();
      toast(`상태 저장 실패: ${err.message}`, true);
    }
  }

  async function reanalyze(ids, all = false) {
    try {
      const r = await apiPost('reanalyze', { ids, all });
      toast(r.message || '재분석을 요청했습니다.');
    } catch (err) {
      toast(`재분석 요청 실패: ${err.message}`, true);
    }
  }

  async function runNow() {
    const btn = $('#btnRun');
    btn.disabled = true;
    try {
      const r = await apiPost('runNow');
      toast(r.message || '수집을 시작합니다.');
      if (state.demo) { demoRun(); return; }
      setRun(r.run);
    } catch (err) {
      toast(`실행 요청 실패: ${err.message}`, true);
      renderRun();
    }
  }

  // ── 실행 진행 표시 ─────────────────────────────────────────────────────────
  const RUN_ICON = { scheduled: '⏳', collecting: '🔎', analyzing: '🤖', continuing: '⏸', collector: '🛰', done: '✅', error: '⚠' };
  const POLL_MS = 8000;

  /** 서버에서 받은 실행 상태 반영. 진행 중이면 폴링 시작, 끝났으면 목록을 다시 불러온다 */
  function setRun(run) {
    const wasActive = !!(state.run && state.run.active);
    state.run = run || null;
    if (run) state.run.clientOffset = Date.now() - (run.now || Date.now()); // 서버·브라우저 시계 차이 보정
    renderRun();
    if (state.run && state.run.active) startPolling();
    else {
      stopPolling();
      if (wasActive && state.run) {
        toast(state.run.message || '완료', state.run.state === 'error');
        load({ quiet: true });
      }
    }
  }

  function startPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(async () => {
      if (document.hidden) return;
      try {
        const r = await apiGet('status');
        if (r.queue) state.queue = r.queue;
        setRun(r.run);
      } catch { /* 일시적인 네트워크 오류는 다음 주기에 다시 시도 */ }
    }, POLL_MS);
    // 경과 시간 표시를 1초마다 갱신
    state.tickTimer = setInterval(renderRun, 1000);
  }

  function stopPolling() {
    clearInterval(state.pollTimer);
    clearInterval(state.tickTimer);
    state.pollTimer = state.tickTimer = null;
  }

  function fmtElapsed(ms) {
    const sec = Math.max(0, Math.round(ms / 1000));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  }
  function fmtClock(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function renderRun() {
    const r = state.run;
    const strip = $('#runStrip');
    const chip = $('#runChip');
    const btn = $('#btnRun');
    const active = !!(r && r.active);
    btn.disabled = active;
    btn.textContent = active ? '⏳ 실행 중…' : '▶ 지금 수집';

    if (!r || !r.state) { strip.hidden = true; chip.hidden = true; return; }
    const KIND = { manual: '지금 수집', auto: '정기 수집', queue: '대기열 분석', collector: '수집기 수신분 분석' };

    if (active) {
      const now = Date.now() - (r.clientOffset || 0);
      const since = r.startedAt || r.requestedAt || now;
      let pct = null;
      if (r.state === 'collecting' && r.steps) pct = Math.round(((r.step - 1) / r.steps) * 30);  // 수집 0~30%
      if (r.state === 'analyzing' && r.total) pct = 30 + Math.round((r.done / r.total) * 70);   // 분석 30~100%
      if (r.state === 'analyzing' && !r.total) pct = 30;
      $('.run-icon', strip).textContent = RUN_ICON[r.state] || '⏳';
      $('.run-text', strip).textContent = r.message || '실행 중';
      const meta = $('.run-meta', strip);
      meta.textContent = `${KIND[r.kind] || '실행'} · 경과 ${fmtElapsed(now - since)}`
        + (r.state === 'scheduled' && now - (r.requestedAt || now) > 4 * 60000 ? ' · 시작이 늦어지고 있어요 (Google 트리거 대기)' : '')
        + (r.collector === 'running' && r.state !== 'collector' ? ' · GitHub 수집기도 실행 중' : '');
      if (r.gh && r.gh.url) {
        const a = document.createElement('a');
        a.href = r.gh.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'GitHub 실행 기록';
        meta.append(' · ', a);
      }
      const bar = $('.run-bar span', strip);
      bar.parentElement.classList.toggle('indeterminate', pct === null);
      bar.style.width = pct === null ? '' : `${pct}%`;
      strip.className = 'run-strip';
      strip.hidden = false;
      chip.hidden = true;
    } else {
      strip.hidden = true;
      const when = fmtClock(r.finishedAt || r.updatedAt);
      chip.textContent = `${RUN_ICON[r.state] || ''} 마지막 실행 ${when} · ${r.message || ''}`;
      chip.classList.toggle('error', r.state === 'error');
      chip.title = KIND[r.kind] || '';
      chip.hidden = false;
    }
  }

  /** 데모 모드: 진행 표시가 어떻게 보이는지 흉내 */
  function demoRun() {
    const t0 = Date.now();
    const steps = [
      [0, { state: 'scheduled', message: '시작 대기 중 (보통 1분 이내)' }],
      [1500, { state: 'collecting', step: 1, steps: 2, message: '사람인 · 유틸리티/설비 수집 중 (1/2)', startedAt: t0 + 1500 }],
      [3500, { state: 'collecting', step: 2, steps: 2, message: '삼성채용 수집 중 (2/2)' }],
      [5000, { state: 'analyzing', done: 0, total: 6, message: 'AI 분석 중 0/6' }],
      [6500, { state: 'analyzing', done: 3, total: 6, message: 'AI 분석 중 3/6' }],
      [8000, { state: 'analyzing', done: 6, total: 6, message: 'AI 분석 중 6/6' }],
      [9000, { state: 'done', finishedAt: t0 + 9000, message: '완료: 새 공고 6건 · 분석 6건 (데모)' }],
    ];
    let run = { kind: 'manual', requestedAt: t0 };
    steps.forEach(([ms, patch]) => setTimeout(() => {
      run = Object.assign({}, run, patch, { active: patch.state !== 'done', now: Date.now() });
      const wasActive = state.run && state.run.active;
      state.run = run;
      renderRun();
      if (!run.active && wasActive) { clearInterval(state.tickTimer); state.tickTimer = null; toast(run.message); }
      else if (run.active && !state.tickTimer) state.tickTimer = setInterval(renderRun, 1000);
    }, ms));
  }

  // ── 설정 모달 ─────────────────────────────────────────────────────────────
  function openSettings() {
    fillSettings();
    if (state.draftIsPlaceholder && !state.demo && !state.loading) $('#settingsTabs [data-pane="connect"]').click();
    $('#apiUrl').value = apiUrl();
    $('#apiToken').value = apiToken();
    $('#reanalyzeAfterSave').checked = false;
    const q = state.queue;
    $('#queueInfo').textContent = state.demo ? '데모 모드에서는 저장 내용이 이 화면에만 반영됩니다.'
      : q ? `분석 대기 ${q.pending}건 · 3회 실패 ${q.error}건 (Raw 시트의 '메모' 열에서 원인 확인)` : '';
    $('#settings').showModal();
  }

  /** 설정 창 내용 채우기. 서버 설정이 아직 없으면(불러오는 중·연결 실패) 기본값 대신 안내만 보여 주고 저장을 막는다 */
  function fillSettings() {
    state.draftIsPlaceholder = !state.config && !state.demo;
    state.draft = JSON.parse(JSON.stringify(state.config || demoData().config));
    renderSettings();
    const form = $('#settingsForm');
    form.classList.toggle('placeholder', state.draftIsPlaceholder);
    const msg = state.loading
      ? '⏳ 서버에서 내 설정을 불러오는 중입니다… (처음엔 10초쯤 걸릴 수 있어요. 도착하면 여기에 바로 표시됩니다)'
      : '⚠ 서버 설정을 불러오지 못했습니다. [연결] 탭에서 웹앱 URL·API 토큰을 확인하세요. 설정은 서버(Config 시트)에 그대로 있습니다.';
    form.querySelectorAll('.pane-notice').forEach(el => { el.textContent = msg; });
    $('#btnSaveSettings').disabled = state.draftIsPlaceholder;
  }

  /** 불러오기가 끝났을 때 설정 창이 '불러오는 중'으로 열려 있으면 실제 설정으로 바꾼다 */
  function refreshPlaceholderSettings() {
    if ($('#settings').open && state.draftIsPlaceholder) fillSettings();
  }

  function renderSettings() {
    const d = state.draft;
    const labels = d.settingLabels || {};
    const groups = d.settingGroups || {};
    const pf = $('#profileFields');
    const of = $('#opsFields');
    pf.replaceChildren();
    of.replaceChildren();
    const textareaKeys = ['profile_summary', 'certifications', 'blocked_companies'];
    const numberKeys = ['strong_threshold', 'review_threshold', 'min_score', 'max_per_target', 'batch_size', 'health_zero_runs'];
    const row = document.createElement('div');
    row.className = 'field-row';
    const opsRow = document.createElement('div');
    opsRow.className = 'field-row';
    Object.keys(d.settings).forEach(key => {
      const label = document.createElement('label');
      label.className = 'field';
      const span = document.createElement('span');
      span.textContent = labels[key] || key;
      let input;
      if (textareaKeys.includes(key)) {
        input = document.createElement('textarea');
        input.rows = key === 'profile_summary' ? 7 : 3;
      } else {
        input = document.createElement('input');
        input.type = numberKeys.includes(key) ? 'number' : 'text';
        if (input.type === 'number') { input.min = 0; input.max = 100; }
      }
      input.value = d.settings[key] ?? '';
      input.addEventListener('input', () => { d.settings[key] = input.value; });
      label.append(span, input);
      if (groups[key] === 'ops') (numberKeys.includes(key) ? opsRow : of).append(label);
      else (numberKeys.includes(key) ? row : pf).append(label);
    });
    pf.append(row);
    of.append(opsRow);
    renderHealthTable();

    renderRuleList('#hardRules', d.hardRules, 'hard');
    renderRuleList('#penaltyRules', d.penaltyRules, 'penalty');
    renderRuleList('#targets', d.targets, 'target');
  }

  function renderHealthTable() {
    const box = $('#healthTable');
    const rows = state.health || [];
    if (!rows.length) { box.textContent = '아직 수집 기록이 없습니다.'; return; }
    const table = document.createElement('table');
    table.className = 'health';
    const head = document.createElement('tr');
    ['수집 대상', '최근 실행', '목록', '연속 0건', '마지막 정상'].forEach(t => { const th = document.createElement('th'); th.textContent = t; head.append(th); });
    table.append(head);
    rows.forEach(h => {
      const tr = document.createElement('tr');
      if (h.warn) tr.className = 'warn';
      [h.name, h.lastRun || '-', h.lastCount == null ? '-' : `${h.lastCount}건`, h.zeroStreak ? `${h.zeroStreak}회${h.lastError ? ' (실패)' : ''}` : '-', h.lastOkAt || '-']
        .forEach(t => { const td = document.createElement('td'); td.textContent = t; tr.append(td); });
      if (h.lastError) tr.title = h.lastError;
      table.append(tr);
    });
    box.replaceChildren(table);
  }

  async function testNotify() {
    const btn = $('#btnTestMail');
    btn.disabled = true;
    try {
      const r = await apiPost('testNotify');
      toast(r.message || '테스트 메일을 보냈습니다.', r.sent === false);
    } catch (err) {
      toast(`메일 발송 실패: ${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  function renderRuleList(sel, list, kind) {
    const box = $(sel);
    box.replaceChildren(...list.map((item, i) => {
      const row = document.createElement('div');
      row.className = `rule ${kind}` + (item.enabled ? '' : ' off');

      const sw = document.createElement('label');
      sw.className = 'switch';
      sw.title = '사용';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!item.enabled;
      cb.addEventListener('change', () => { item.enabled = cb.checked; row.classList.toggle('off', !cb.checked); });
      sw.append(cb, document.createElement('span'));

      const rid = document.createElement('span');
      rid.className = 'rid';
      rid.textContent = item.id || '새';

      const cells = [sw, rid];
      let sub = null;
      if (kind === 'target') {
        const name = textInput(item.name, '이름', v => { item.name = v; });
        name.classList.add('tname');
        const url = textInput(item.url, 'https://… (목록·검색 결과 페이지)', v => { item.url = v; refreshHint(); });
        url.type = 'url';
        cells.push(name, url);

        // 2번째 줄: 파서 · 수집 방식 · 대상별 키워드
        sub = document.createElement('div');
        sub.className = 'target-sub';
        const parsers = state.draft.parsers || DEFAULT_PARSERS;
        const parser = document.createElement('select');
        parser.title = '파서 (사이트 모듈)';
        parser.append(new Option('파서: 자동 (도메인)', 'auto'), ...parsers.map(p => new Option(`파서: ${p.label}`, p.id)));
        parser.value = item.parser || 'auto';
        parser.addEventListener('change', () => { item.parser = parser.value; refreshHint(); });
        const runner = document.createElement('select');
        runner.title = '수집 방식';
        [['gas', '수집: Apps Script'], ['python', '수집: Python'], ['browser', '수집: Python+브라우저']]
          .forEach(([v, l]) => runner.append(new Option(l, v)));
        runner.value = item.runner || 'gas';
        runner.addEventListener('change', () => { item.runner = runner.value; refreshHint(); });
        const kw = textInput(item.keywords, '대상별 키워드 필터 (비우면 기본값)', v => { item.keywords = v; });
        kw.title = '이 키워드가 제목·직무에 들어간 공고만 수집합니다. 비우면: 사람인·잡코리아는 필터 없음, 그 외는 희망 직무 키워드';
        const hint = document.createElement('small');
        hint.className = 'target-hint';
        sub.append(parser, runner, kw, hint);

        const hs = (state.health || []).find(h => h.id === item.id);
        const status = document.createElement('small');
        status.className = 'target-hint' + (hs && hs.warn ? ' warn' : '');
        if (hs && hs.lastRun) {
          status.textContent = `최근 수집 ${hs.lastRun} · 목록 ${hs.lastCount ?? 0}건`
            + (hs.zeroStreak ? ` · ⚠ ${hs.zeroStreak}회 연속 ${hs.lastError ? '실패' : '0건'}` : '');
        }
        sub.append(status);

        function refreshHint() {
          const pid = item.parser && item.parser !== 'auto' ? item.parser
            : (Object.keys(PARSER_HOSTS).find(k => PARSER_HOSTS[k].test(item.url || '')) || 'generic');
          const p = parsers.find(x => x.id === pid);
          const bad = p && !p.runners.includes(item.runner || 'gas');
          hint.textContent = bad ? `⚠ ${p.label} 파서는 '${p.runners.join(' / ')}' 수집만 지원합니다.`
            : (item.parser === 'auto' || !item.parser) && p ? `→ ${p.label} 파서 사용` : '';
          hint.classList.toggle('warn', !!bad);
        }
        refreshHint();
      } else {
        cells.push(textInput(item.text, kind === 'hard' ? '예: 경력 7년 이상 필수' : '예: 교대근무', v => { item.text = v; }));
        if (kind === 'penalty') {
          const pts = document.createElement('div');
          pts.className = 'pts';
          const n = document.createElement('input');
          n.type = 'number'; n.min = 0; n.max = 100; n.step = 1;
          n.value = item.points ?? 10;
          n.title = '감점';
          n.addEventListener('input', () => { item.points = Math.abs(Number(n.value) || 0); });
          const unit = document.createElement('span');
          unit.textContent = '점 감점';
          pts.append(n, unit);
          cells.push(pts);
        }
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'del';
      del.title = '삭제';
      del.textContent = '🗑';
      del.addEventListener('click', () => { list.splice(i, 1); renderRuleList(sel, list, kind); });
      cells.push(del);
      row.append(...cells);
      if (sub) row.append(sub);
      return row;
    }));
  }

  function textInput(value, placeholder, onInput) {
    const i = document.createElement('input');
    i.type = 'text';
    i.value = value || '';
    i.placeholder = placeholder;
    i.addEventListener('input', () => onInput(i.value));
    return i;
  }

  function addRule(kind) {
    const d = state.draft;
    if (kind === 'hard') { d.hardRules.push({ id: '', text: '', enabled: true }); renderRuleList('#hardRules', d.hardRules, 'hard'); }
    if (kind === 'penalty') { d.penaltyRules.push({ id: '', text: '', points: 15, enabled: true }); renderRuleList('#penaltyRules', d.penaltyRules, 'penalty'); }
    if (kind === 'target') { d.targets.push({ id: '', name: '', url: '', runner: 'gas', parser: 'auto', keywords: '', enabled: true }); renderRuleList('#targets', d.targets, 'target'); }
    const list = $(`#${{ hard: 'hardRules', penalty: 'penaltyRules', target: 'targets' }[kind]}`);
    const inputs = $$('input[type="text"]', list.lastElementChild);
    inputs[0]?.focus();
  }

  async function saveSettings() {
    const btn = $('#btnSaveSettings');
    if (state.draftIsPlaceholder && !state.demo) {
      toast('서버 설정을 불러오지 못해 저장할 수 없습니다. 연결 탭에서 URL·토큰을 먼저 확인하세요.', true);
      return;
    }
    const reanalyzeAll = $('#reanalyzeAfterSave').checked;
    const d = state.draft;
    const payload = {
      settings: d.settings,
      hardRules: d.hardRules.filter(r => r.text.trim()),
      penaltyRules: d.penaltyRules.filter(r => r.text.trim()),
      targets: d.targets.filter(t => t.url.trim()),
    };
    const bad = payload.targets.find(t => !/^https?:\/\//i.test(t.url.trim()));
    if (bad) { toast(`URL 형식이 올바르지 않습니다: ${bad.url}`, true); return; }

    btn.disabled = true;
    try {
      const r = await apiPost('saveConfig', { config: payload });
      state.config = r.config || Object.assign({}, state.config, payload);
      if (reanalyzeAll) await reanalyze(null, true);
      $('#settings').close();
      toast(reanalyzeAll ? '저장했고, 공고 재분석을 예약했습니다.' : '조건을 저장했습니다. 다음 분석부터 적용됩니다.');
      render();
    } catch (err) {
      toast(`저장 실패: ${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  function saveConnection() {
    const url = $('#apiUrl').value.trim();
    const token = $('#apiToken').value.trim();
    const def = ((window.APP_CONFIG || {}).API_URL || '').trim();
    if (url && url !== def) localStorage.setItem(LS_URL, url); else localStorage.removeItem(LS_URL);
    if (token) localStorage.setItem(LS_TOKEN, token); else localStorage.removeItem(LS_TOKEN);
    $('#settings').close();
    load();
  }

  // ── 데모 데이터 ───────────────────────────────────────────────────────────
  function demoData() {
    const t = todayStr();
    const plus = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
    return {
      serverTime: `${t} 08:05`,
      queue: { pending: 0, error: 0 },
      health: [
        { id: 'T1', name: '사람인 · 유틸리티/설비', lastRun: `${t} 08:00`, lastCount: 40, lastOkAt: `${t} 08:00`, lastError: '', zeroStreak: 0, warn: false },
        { id: 'T2', name: '잡코리아 · 유틸리티/설비', lastRun: `${t} 07:41`, lastCount: 20, lastOkAt: `${t} 07:41`, lastError: '', zeroStreak: 0, warn: false },
        { id: 'T3', name: '현대자동차 채용', lastRun: `${t} 07:43`, lastCount: 87, lastOkAt: `${t} 07:43`, lastError: '', zeroStreak: 0, warn: false },
        { id: 'T4', name: '기아 채용', lastRun: `${t} 07:44`, lastCount: 0, lastOkAt: `${plus(-2)} 07:44`, lastError: '', zeroStreak: 3, warn: true },
        { id: 'T5', name: '삼성채용', lastRun: `${t} 08:01`, lastCount: 7, lastOkAt: `${t} 08:01`, lastError: '', zeroStreak: 0, warn: false },
      ],
      config: {
        settings: {
          profile_summary: '(샘플) 제조업에서 유틸리티 설비를 운영해 온 설비 엔지니어',
          certifications: '보유: (여기에 입력)\n미보유: (여기에 입력)',
          keywords: '공무, 유틸리티, Utility, 설비보전, 설비기술, 플랜트, 동력, 수처리, 공조냉동',
          regions: '화성, 평택, 수원, 안산, 오산, 천안, 아산',
          title_exclude: '아르바이트, 사무보조, 간호사, 고객응대, 수납, 텔레마케팅',
          strong_threshold: '80', review_threshold: '60', min_score: '40', max_per_target: '20',
          gemini_model: 'gemini-3.5-flash-lite',
          notify_email: '', blocked_companies: '', notify_grades: '강력 추천', dashboard_url: '',
          health_zero_runs: '3', batch_size: '3',
        },
        settingGroups: {
          blocked_companies: 'profile', profile_summary: 'profile', certifications: 'profile', keywords: 'profile', regions: 'profile', title_exclude: 'profile',
          strong_threshold: 'profile', review_threshold: 'profile', min_score: 'profile',
          notify_email: 'ops', notify_grades: 'ops', dashboard_url: 'ops', health_zero_runs: 'ops', batch_size: 'ops',
          max_per_target: 'ops', gemini_model: 'ops',
        },
        settingLabels: {
          blocked_companies: '차단한 회사 (한 줄에 하나)', profile_summary: '내 프로필 요약', certifications: '자격증 (보유 / 미보유)',
          keywords: '희망 직무 키워드 (쉼표 구분)', regions: '희망 근무지 (쉼표 구분)',
          title_exclude: '제목 사전 제외어 (AI 분석 없이 건너뜀, 쉼표 구분)',
          strong_threshold: '강력 추천 기준 점수', review_threshold: '검토 추천 기준 점수',
          min_score: '이 점수 미만은 제외', max_per_target: '수집 대상당 최대 신규 공고 수', gemini_model: 'Gemini 모델',
          notify_email: '알림 받을 메일 주소 (쉼표로 여러 개, 비우면 알림 끔)', notify_grades: '알림 보낼 등급 (쉼표 구분)',
          dashboard_url: '대시보드 주소 (메일에 링크로 넣음)', health_zero_runs: '목록 0건이 몇 번 연속되면 경고할지',
          batch_size: '한 번의 AI 호출로 분석할 공고 수 (1~5, 1이면 1건씩)',
        },
        hardRules: [
          { id: 'H1', text: '경력 7년 이상을 필수로 요구하는 공고', enabled: true },
          { id: 'H2', text: "대기/수질/폐기물 환경기사 자격증이 '필수'인 공고 (우대사항이면 해당 없음)", enabled: true },
          { id: 'H3', text: '단순 차량 A/S·자동차 정비직 (생산설비가 아닌 차량 정비)', enabled: true },
          { id: 'H4', text: '접수가 이미 마감된 공고 (마감일이 오늘보다 이전)', enabled: true },
        ],
        penaltyRules: [
          { id: 'P1', text: '교대근무 (2조2교대, 3조2교대, 4조3교대 등)', points: 15, enabled: true },
          { id: 'P2', text: '희망 근무지 외 지역', points: 20, enabled: true },
          { id: 'P3', text: '동종업계 수평 이동', points: 15, enabled: true },
        ],
        targets: [
          { id: 'T1', name: '사람인 · 유틸리티/설비', url: 'https://www.saramin.co.kr/zf_user/search/recruit?searchType=search&searchword=유틸리티 설비&recruitSort=reg_dt', runner: 'gas', parser: 'saramin', keywords: '', enabled: true },
          { id: 'T2', name: '잡코리아 · 유틸리티/설비', url: 'https://www.jobkorea.co.kr/Search/?stext=유틸리티 설비&tabType=recruit&ord=RegDtDesc', runner: 'python', parser: 'jobkorea', keywords: '', enabled: true },
          { id: 'T3', name: '현대자동차 채용', url: 'https://talent.hyundai.com/apply/applyList.hc', runner: 'browser', parser: 'hyundai_kia', keywords: '설비, 보전, 생산기술, 플랜트, 공무, 유틸리티, Utility, 동력, 공조, 수처리, 인프라, Facility, 시설, 에너지, EHS, 안전관리', enabled: true },
          { id: 'T4', name: '기아 채용', url: 'https://career.kia.com/apply/applyList.kc', runner: 'browser', parser: 'hyundai_kia', keywords: '설비, 보전, 생산기술, 플랜트, 공무, 유틸리티, Utility, 동력, 공조, 수처리, 인프라, Facility, 시설, 에너지, EHS, 안전관리', enabled: true },
          { id: 'T5', name: '삼성채용', url: 'https://www.samsungcareers.com/hr/', runner: 'gas', parser: 'samsung', keywords: '설비, 보전, 생산기술, 플랜트, 공무, 유틸리티, Utility, 동력, 공조, 수처리, 인프라, Facility, 시설, 에너지, EHS, 안전관리', enabled: true },
        ],
      },
      jobs: [
        { id: 'Jdemo1', employees: 420, companyType: '중견기업', salary: '4,500~5,500만원', career: '경력 3~6년', shift: '주간', collectedAt: `${t} 08:01`, company: '(샘플) 한빛정밀화학', title: '유틸리티 설비 엔지니어 (경력 3~6년)', location: '경기 화성시', workType: '정규직 · 주간 상근', deadline: plus(9), grade: '강력 추천', score: 88,
          summary: '정밀화학 제조사의 유틸리티 파트 경력직 채용\n공조기·냉동기·보일러 운영 및 PW 설비 예방보전 담당\n경력 3년 이상, 공조냉동기계기사 우대, 주간 상근',
          matchPoints: '수처리 설비 운영 경험 → 정제수 설비 관리 업무\n진동 진단 기반 예지보전 → 회전기기 PM 업무', cautions: '[주의] 연봉 정보가 공고에 없음', url: 'https://example.com/demo1', status: '미확인', source: '사람인 · 유틸리티/설비', duplicates: '잡코리아 · 유틸리티/설비|https://example.com/demo1-jk' },
        { id: 'Jdemo2', employees: 35, companyType: '', salary: '', career: '경력 3년 이상', shift: '4조2교대', collectedAt: `${t} 08:02`, company: '(샘플) 그린바이오팜', title: '공무팀 설비보전 담당자', location: '경기 평택시', workType: '정규직 · 4조2교대', deadline: plus(2), grade: '조건부/감점', score: 62,
          summary: '바이오 의약품 생산공장 공무팀 신입/경력 채용\n클린룸 공조·유틸리티 설비 운영 및 보전\n4조2교대 근무, GMP 경험 우대',
          matchPoints: '유틸리티 운영 경험 → 클린룸 공조 관리\n시공 관리 경험 → 설비 증설 프로젝트', cautions: '[-15] 교대근무 (2조2교대, 3조2교대, 4조3교대 등) — "4조2교대 근무"\n[-15] 동종업계 수평 이동 — "바이오 의약품 생산"', url: 'https://example.com/demo2', status: '관심', source: '잡코리아 · 평택 설비보전' },
        { id: 'Jdemo3', employees: 120, companyType: '중소기업', salary: '회사 내규에 따름', career: '경력 2년 이상', shift: '주간', collectedAt: `${plus(-1)} 18:03`, company: '(샘플) 대한에너지솔루션', title: '플랜트 동력설비 운영 (보일러/냉동기)', location: '충남 천안시', workType: '정규직 · 주간 상근', deadline: '상시', grade: '검토 추천', score: 74,
          summary: '산업단지 열병합 플랜트의 동력설비 운영 인력 채용\n보일러·냉동기·공기압축기 운전 및 에너지 절감 개선\n경력 2년 이상, 에너지관리기사 우대',
          matchPoints: '공기압축기·냉동기·보일러 운영 경험 → 동력설비 운전\n교번·로테이션 운전 최적화 → 에너지 절감 과제', cautions: '[주의] 근무 위치가 산업단지 내 정확한 주소 미기재', url: 'https://example.com/demo3', status: '미확인', source: '사람인 · 공무/수처리' },
        { id: 'Jdemo4', salary: '', career: '경력 5년 이상', shift: '', collectedAt: `${plus(-2)} 08:04`, company: '(샘플) 클린워터엔지니어링', title: '수처리 환경관리 책임자', location: '경기 안산시', workType: '정규직', deadline: plus(5), grade: '제외됨', score: 55,
          summary: '폐수처리장 운영 책임자 채용\n방류수 수질 관리 및 인허가 대응\n수질환경기사 필수, 경력 5년 이상',
          matchPoints: '수처리 설비 운영 경험', cautions: '[제외] 대기/수질/폐기물 환경기사 자격증이 \'필수\'인 공고 (우대사항이면 해당 없음) — "수질환경기사 필수"', url: 'https://example.com/demo4', status: '미확인', source: '사람인 · 공무/수처리' },
        { id: 'Jdemo5', employees: 1500, companyType: '', salary: '5,000만원 이상', career: '경력 4년 이상', shift: '주간', collectedAt: `${plus(-3)} 08:04`, company: '(샘플) 미래반도체소재', title: 'Facility 인프라 엔지니어 (UT)', location: '경기 오산시', workType: '정규직 · 주간 상근', deadline: plus(14), grade: '강력 추천', score: 84,
          summary: '반도체 소재 공장 Facility(UT) 인프라 담당 경력 채용\nN2·CDA·PCW·공조 시스템 운영 및 개선\n경력 3~8년, 설비 진단 경험 우대',
          matchPoints: '질소발생장치(PSA)·압축공기 운영 → N2/CDA 시스템\n데이터 트렌드 분석 예지보전 → 설비 진단 우대사항', cautions: '', url: 'https://example.com/demo5', status: '지원완료', source: '삼성 채용' },
      ],
    };
  }

  function demoPost(action, data) {
    if (action === 'updateStatus') return { id: data.id, status: data.status };
    if (action === 'saveConfig') return { config: Object.assign({}, state.config, data.config) };
    if (action === 'reanalyze') return { message: '데모 모드: 실제 재분석은 연동 후 동작합니다.' };
    if (action === 'runNow') return { message: '데모 모드: 실제 수집은 연동 후 동작합니다.' };
    if (action === 'testNotify') return { message: '데모 모드: 실제 메일은 연동 후 발송됩니다.' };
    return {};
  }

  // ── 이벤트 연결 ───────────────────────────────────────────────────────────
  function bind() {
    $$('#tabs button').forEach(b => b.addEventListener('click', () => { state.tab = b.dataset.tab; saveView(); render(); }));
    ['#search', '#sort', '#region', '#size', '#statusFilter', '#hideClosed'].forEach(sel => {
      $(sel).addEventListener(sel === '#search' ? 'input' : 'change', () => { saveView(); render(); });
    });
    $('#btnRefresh').addEventListener('click', () => load());
    $('#btnRun').addEventListener('click', runNow);
    $('#btnSettings').addEventListener('click', openSettings);
    $('#btnCloseSettings').addEventListener('click', () => $('#settings').close());
    $('#btnCancelSettings').addEventListener('click', () => $('#settings').close());
    $('#btnSaveSettings').addEventListener('click', saveSettings);
    $('#btnSaveConn').addEventListener('click', saveConnection);
    $('#btnTestMail').addEventListener('click', testNotify);
    $$('[data-add]').forEach(b => b.addEventListener('click', () => addRule(b.dataset.add)));
    $$('#settingsTabs button').forEach(b => b.addEventListener('click', () => {
      $$('#settingsTabs button').forEach(x => x.classList.toggle('active', x === b));
      $$('.pane').forEach(p => p.classList.toggle('active', p.dataset.pane === b.dataset.pane));
    }));
  }

  function saveView() {
    localStorage.setItem(LS_VIEW, JSON.stringify({
      tab: state.tab, sort: $('#sort').value, size: $('#size').value, hideClosed: $('#hideClosed').checked,
    }));
  }
  function restoreView() {
    try {
      const v = JSON.parse(localStorage.getItem(LS_VIEW) || '{}');
      if (v.tab) state.tab = v.tab;
      if (v.sort) $('#sort').value = v.sort;
      if (v.size) $('#size').value = v.size;
      if (typeof v.hideClosed === 'boolean') $('#hideClosed').checked = v.hideClosed;
    } catch { /* 무시 */ }
  }

  bind();
  restoreView();
  // 마지막으로 받은 목록을 먼저 보여 주고(Apps Script 첫 응답은 느림), 새 데이터가 오면 바꾼다
  const cached = apiUrl() ? loadCache() : null;
  if (cached) {
    state.jobs = cached.jobs;
    state.health = cached.health;
    state.cachedRegions = (cached.settings || {}).regions || '';
    state.cachedBlocked = (cached.settings || {}).blocked_companies || '';
    state.fromCache = true;
    render();
    setSync(`저장된 화면 표시 중 · 새로 불러오는 중…`);
  }
  load({ quiet: !!cached });
  const every = Number((window.APP_CONFIG || {}).AUTO_REFRESH_MIN) || 0;
  if (every > 0) setInterval(() => { if (!state.demo && !document.hidden && !$('#settings').open && document.activeElement?.tagName !== 'TEXTAREA') load({ quiet: true }); }, every * 60000);
})();
