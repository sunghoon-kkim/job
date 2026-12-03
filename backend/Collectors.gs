/**
 * ============================================================================
 *  사이트별 수집 모듈 (Apps Script, 수집 방식 = gas)
 * ============================================================================
 *
 *  모듈 하나 = 사이트 하나. COLLECTORS에 등록된 모듈은 아래 형식을 따른다.
 *
 *    {
 *      label:        '사람인',                          // 화면 표시용
 *      match:        url => boolean,                    // 파서=auto 일 때 URL로 자동 선택
 *      runners:      ['gas', 'python', 'browser'],      // 지원하는 수집 방식
 *      keywordFilter: false,                            // true면 키워드가 들어간 공고만 남김
 *      list:         target => Item[],                  // 목록 수집
 *      detail:       item => string,                    // 상세 본문 텍스트
 *    }
 *
 *    Item = { url, title, company?, location?, deadline?, workType?, extra?, matchText?, ... }
 *      - url       : 중복 판정 기준이자 대시보드 '원본 보기' 링크
 *      - extra     : 목록에서 얻은 부가 정보 (본문 앞에 붙어 AI에 전달)
 *      - matchText : 키워드 필터에 쓸 텍스트 (없으면 title + extra)
 *
 *  ▶ 새 기업 채용관 추가하기
 *    1) 아래 템플릿(exampleCorp)을 복사해 list/detail을 구현하고 COLLECTORS에 등록
 *    2) Python 수집기(scripts/collector.py)의 PARSERS에도 같은 이름으로 등록하면
 *       python/browser 방식으로도 돌릴 수 있다
 *    3) 대시보드 [⚙ 조건 설정 ▸ 수집 대상]에서 URL을 추가하고 파서를 고른다
 *    구조가 단순한 사이트는 모듈 없이 파서 'generic'(키워드가 들어간 링크 수집)으로도 충분하다.
 */

const COLLECTORS = {
  saramin: {
    label: '사람인',
    match: url => /saramin\.co\.kr/i.test(url),
    runners: ['gas', 'python', 'browser'],
    keywordFilter: false, // 검색 결과 URL 자체가 필터
    list: target => parseSaraminList_(fetchHtml_(target.url)),
    detail: item => fetchDetailUrls_(item),
  },

  jobkorea: {
    label: '잡코리아',
    match: url => /jobkorea\.co\.kr/i.test(url),
    runners: ['gas', 'python', 'browser'],
    keywordFilter: false,
    list: target => parseJobkoreaList_(fetchHtml_(target.url)),
    detail: item => fetchDetailUrls_(item),
  },

  samsung: {
    label: '삼성채용',
    match: url => /samsungcareers\.com/i.test(url),
    runners: ['gas', 'python', 'browser'],
    keywordFilter: true, // 전 계열사 공고가 섞여 있으므로 직무 키워드로 거른다
    list: target => listSamsung_(target),
    detail: item => detailSamsung_(item),
  },

  hyundai_kia: {
    label: '현대차·기아',
    match: url => /talent\.hyundai\.com|career\.kia\.com/i.test(url),
    runners: ['browser'], // NetFunnel 대기열 + 세션 필요 → Python 수집기(Playwright) 전용
    keywordFilter: true,
    list: null,
    detail: null,
  },

  generic: {
    label: '일반 (키워드 링크)',
    match: () => false,
    runners: ['gas', 'python', 'browser'],
    keywordFilter: true,
    list: target => parseGenericList_(target.url, fetchHtml_(target.url)),
    detail: item => fetchDetailUrls_(item),
  },

  /* ── 새 모듈 템플릿 (복사해서 이름을 바꾸고 주석을 풀어 사용) ──
  exampleCorp: {
    label: '예시기업 채용관',
    match: url => /careers\.example\.com/i.test(url),
    runners: ['gas', 'python', 'browser'],
    keywordFilter: true,
    list: target => {
      const data = JSON.parse(fetchHtml_('https://careers.example.com/api/jobs?page=1'));
      return data.items.map(j => ({
        url: 'https://careers.example.com/jobs/' + j.id,
        title: j.title, company: '예시기업', location: j.location, deadline: j.endDate,
        extra: [j.department, j.career].join(' / '),
      }));
    },
    detail: item => htmlToText_(fetchHtml_(item.url)),
  },
  */
};

const PARSER_IDS = Object.keys(COLLECTORS);

/** 대상의 파서 이름: 지정값(auto 제외) → URL 자동 판별 → generic */
function resolveParser_(target) {
  if (target.parser && target.parser !== 'auto' && COLLECTORS[target.parser]) return target.parser;
  return PARSER_IDS.find(k => COLLECTORS[k].match(target.url)) || 'generic';
}

/** 수집 대상의 키워드 필터: 대상별 키워드가 있으면 그것, 없으면 모듈 설정에 따라 전역 키워드 */
function targetKeywords_(target, cfg, collector) {
  const own = splitList_(target.keywords);
  if (own.length) return own;
  return collector.keywordFilter ? splitList_(cfg.settings.keywords) : [];
}

/** 목록 항목이 키워드·제목 제외어 조건을 통과하는지 */
function passesPrefilter_(item, keywords, titleExclude) {
  const title = String(item.title || '');
  if (titleExclude.some(w => title.includes(w))) return false;
  if (!keywords.length) return true;
  const text = String(item.matchText || (title + ' ' + (item.extra || ''))).toLowerCase();
  return keywords.some(k => text.includes(k.toLowerCase()));
}

// ─── 파이프라인에서 호출: gas 방식 대상 수집 → Raw 대기열 ─────────────────────
function collectGasTargets_(cfg, deadline) {
  const known = knownUrlSet_();
  const max = Number(cfg.settings.max_per_target) || 20;
  const titleExclude = splitList_(cfg.settings.title_exclude);
  let total = 0;

  const gasTargets = cfg.targets.filter(t => t.enabled && t.runner === 'gas');
  gasTargets.forEach((t, i) => {
    if (Date.now() > deadline) return;
    setRun_({ state: 'collecting', step: i + 1, steps: gasTargets.length, collected: total, message: `${t.name} 수집 중 (${i + 1}/${gasTargets.length})` });
    const name = resolveParser_(t);
    const col = COLLECTORS[name];
    if (!col.list || !col.runners.includes('gas')) {
      log_('collect', `${t.name}: '${name}' 파서는 Apps Script 수집을 지원하지 않습니다 → 수집 방식을 ${col.runners.join('/')}로 바꾸세요.`);
      return;
    }
    try {
      const keywords = targetKeywords_(t, cfg, col);
      const all = col.list(t);
      recordHealth_(t, all.length, ''); // 목록 0건 감시 (필터 전 건수)
      const passed = all.filter(it => passesPrefilter_(it, keywords, titleExclude));
      const fresh = passed.filter(it => !known.has(normUrl_(it.url))).slice(0, max);
      const batch = [];
      for (const it of fresh) {
        if (Date.now() > deadline) break;
        let body = '';
        try { body = col.detail(it) || ''; } catch (e) { body = ''; } // 상세 실패 시 목록 정보만 사용
        it.body = (it.extra ? '[목록 정보] ' + it.extra + '\n\n' : '') + body;
        it.source = t.name;
        known.add(normUrl_(it.url));
        batch.push(it);
        Utilities.sleep(700);
      }
      appendRaw_(batch);
      total += batch.length;
      let hint = '';
      if (!all.length) { // 0건이면 사이트가 막았는지(차단·확인 페이지) 알 수 있게 받은 페이지 정보를 남긴다
        try { hint = ' · ' + pageHint_(fetchHtml_(t.url)); } catch (e) { hint = ' · ' + (e && e.message || e); }
      }
      log_('collect', `${t.name} [${name}]: 목록 ${all.length} → 필터 통과 ${passed.length} → 신규 ${batch.length}건${hint}`);
    } catch (err) {
      recordHealth_(t, 0, String(err && err.message || err));
      log_('collect 오류', `${t.name} [${name}]: ${err && err.message || err}`);
    }
  });
  return total;
}

// ─── 공통 헬퍼 ────────────────────────────────────────────────────────────────
/** 목록 0건일 때 원인 파악용: 받은 페이지의 크기와 <title> (차단 페이지인지 구분) */
function pageHint_(html) {
  const t = (String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  return `받은 페이지 ${String(html).length}자, 제목 "${stripTags_(t).trim().slice(0, 60)}"`;
}

function fetchHtml_(url, options) {
  let safe = url;
  try { safe = encodeURI(decodeURI(url)); } catch (e) { /* 그대로 사용 */ }
  const opts = Object.assign({
    muteHttpExceptions: true,
    followRedirects: true,
    headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' },
  }, options || {});
  const res = UrlFetchApp.fetch(safe, opts);
  const code = res.getResponseCode();
  if (code >= 400) throw new Error(`HTTP ${code} ${url}`);
  return res.getContentText();
}

/** 상세 URL들의 본문 텍스트. 이미지 URL은 item.images에 모아 둔다 (본문이 이미지인 공고 대비) */
function fetchDetailUrls_(item) {
  item.images = item.images || [];
  return (item.detailUrls || [item.url]).map(u => {
    try {
      const html = fetchHtml_(u);
      imageUrls_(html, u).forEach(x => { if (!item.images.includes(x)) item.images.push(x); });
      return htmlToText_(html);
    } catch (e) { return ''; }
  }).filter(Boolean).join('\n\n');
}

const IMAGE_SKIP_RX = /logo|icon|btn|button|banner|blank|spacer|sns|share|watermark|bullet|arrow|footer|header|common|\.gif(\?|$)|\.svg(\?|$)/i;

/** 본문 영역(본문 class가 있으면 그 안, 없으면 전체)의 이미지 URL. 로고·아이콘 등은 제외 */
function imageUrls_(html, base) {
  const body = (String(html).match(/class="[^"]*user_content[^"]*"[\s\S]*$/) || [html])[0];
  const out = [];
  const rx = /<img\b[^>]*?(?:data-src|data-original|src)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = rx.exec(body))) {
    const src = decodeEntities_(m[1]);
    if (/^data:/i.test(src) || IMAGE_SKIP_RX.test(src)) continue;
    const w = (m[0].match(/width\s*=\s*["']?(\d+)/i) || [])[1];
    if (w && Number(w) < 200) continue;
    const u = absUrl_(src, base);
    if (/^https?:/.test(u) && !out.includes(u)) out.push(u);
  }
  return out.slice(0, 8);
}

function anchors_(html, base) {
  const out = [];
  const rx = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = rx.exec(html))) {
    const href = (m[1].match(/href\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (!href || /^(javascript:|#|mailto:)/i.test(href)) continue;
    out.push({ href: absUrl_(href, base), text: stripTags_(m[2]) });
  }
  return out;
}

// ─── 모듈 1: 사람인 (검색 결과 URL) ──────────────────────────────────────────
function parseSaraminList_(html) {
  const out = [];
  const seen = new Set();
  html.split(/class="item_recruit"/).slice(1).forEach(chunk => {
    const rec = (chunk.match(/rec_idx=(\d+)/) || [])[1];
    if (!rec || seen.has(rec)) return;
    seen.add(rec);
    const pick = rx => stripTags_((chunk.match(rx) || [])[1] || '');
    const conds = [];
    const condBlock = (chunk.match(/class="job_condition"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '';
    condBlock.replace(/<span[^>]*>([\s\S]*?)<\/span>/g, (_, t) => { conds.push(stripTags_(t)); return ''; });
    const sector = pick(/class="job_sector"[^>]*>([\s\S]*?)<\/div>/);
    out.push({
      url: `https://www.saramin.co.kr/zf_user/jobs/relay/view?rec_idx=${rec}`,
      title: pick(/class="job_tit"[\s\S]*?<a[^>]*title="([^"]+)"/),
      company: pick(/class="corp_name"[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/),
      location: conds[0] || '',
      deadline: pick(/class="date"[^>]*>([\s\S]*?)<\/span>/),
      extra: conds.concat(sector ? [sector] : []).join(' / '),
      detailUrls: [`https://www.saramin.co.kr/zf_user/jobs/relay/view-detail?rec_idx=${rec}`],
    });
  });
  return out;
}

// ─── 모듈 2: 잡코리아 (검색 결과 URL) ────────────────────────────────────────
const REGION_RX = /(서울|경기|인천|부산|대구|광주|대전|울산|세종|강원|충북|충남|전북|전남|경북|경남|제주|전남광주)\S*\s+\S+?[시군구](?=\s|$)/;

function parseJobkoreaList_(html) {
  // 카드(CardJob) 단위: 제목 · 기업명(로고 alt / 기업 링크) · 근무지 · 직무
  const out = [];
  const seen = new Set();
  html.split(/data-sentry-component="CardJob"/).slice(1).forEach(chunk => {
    const id = (chunk.match(/\/Recruit\/GI_Read\/(\d+)/) || [])[1];
    if (!id || seen.has(id)) return;
    seen.add(id);
    const title = stripTags_((chunk.match(/data-sentry-component="Title"[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/) || [])[1] || '');
    let company = decodeEntities_((chunk.match(/alt="([^"]+?)\s*로고"/) || [])[1] || '').trim();
    const texts = chunk.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').split(/<[^>]+>/)
      .map(t => decodeEntities_(t).replace(/\s+/g, ' ').trim()).filter(Boolean);
    const ti = texts.indexOf(title);
    if (!company && ti >= 0) company = texts[ti + 1] || '';
    if (company === '희망기업') company = ''; // 기업명 비공개
    const location = (texts.find(t => REGION_RX.test(t)) || '').match(REGION_RX);
    if (!title) return;
    out.push({
      url: `https://www.jobkorea.co.kr/Recruit/GI_Read/${id}`,
      title: title.slice(0, 150),
      company,
      location: location ? location[0] : '',
      extra: (ti >= 0 ? texts.slice(ti + 1, ti + 6) : []).join(' / '),
      detailUrls: [`https://www.jobkorea.co.kr/Recruit/GI_Read/${id}`, `https://www.jobkorea.co.kr/Recruit/GI_Read_Comt_Ifrm?Gno=${id}`],
    });
  });
  if (out.length) return out;

  // 카드 구조를 못 찾으면(사이트 개편) 링크 기준으로라도 수집
  const groups = new Map();
  anchors_(html, 'https://www.jobkorea.co.kr/').forEach(a => {
    const m = a.href.match(/\/Recruit\/GI_Read\/(\d+)/);
    if (!m) return;
    const g = groups.get(m[1]) || [];
    if (a.text) g.push(a.text);
    groups.set(m[1], g);
  });
  groups.forEach((texts, id) => {
    const t = texts.filter(x => x.length >= 4).sort((a, b) => b.length - a.length)[0];
    if (!t) return;
    out.push({
      url: `https://www.jobkorea.co.kr/Recruit/GI_Read/${id}`,
      title: t.slice(0, 150),
      detailUrls: [`https://www.jobkorea.co.kr/Recruit/GI_Read/${id}`, `https://www.jobkorea.co.kr/Recruit/GI_Read_Comt_Ifrm?Gno=${id}`],
    });
  });
  return out;
}

// ─── 모듈 3: 삼성채용 (samsungcareers.com) ───────────────────────────────────
// 목록: POST /hr/list.data (HTML 조각), 상세: GET /recruit/detail.data?seqno= (JSON)
const SAMSUNG_ORIGIN = 'https://www.samsungcareers.com';
const SAMSUNG_LIST_PARAMS = ['strVal', 'strTxt', 'strKey', 'strCompany', 'strType', 'strOrderBy'];

function listSamsung_(target) {
  // 대상 URL에 검색 조건(?strCompany=… 등)이 있으면 그대로 넘긴다
  const q = {};
  (String(target.url).split('?')[1] || '').split('&').forEach(kv => {
    const [k, v] = kv.split('=');
    if (SAMSUNG_LIST_PARAMS.includes(k)) q[k] = decodeURIComponent((v || '').replace(/\+/g, ' '));
  });
  const out = [];
  const seen = new Set();
  for (let page = 1; page <= 10; page++) {
    const payload = Object.assign({ currentPageNo: String(page), intNo: '0', strEntity: '' },
      Object.fromEntries(SAMSUNG_LIST_PARAMS.map(k => [k, q[k] || ''])));
    const html = fetchHtml_(SAMSUNG_ORIGIN + '/hr/list.data', {
      method: 'post',
      payload,
      headers: { 'User-Agent': UA, Referer: SAMSUNG_ORIGIN + '/hr/' },
    });
    const items = parseSamsungList_(html).filter(it => !seen.has(it.seq) && seen.add(it.seq));
    out.push(...items);
    const maxPage = Number((html.match(/data-max="(\d+)"/) || [])[1] || 1);
    if (!items.length || page >= maxPage) break;
  }
  return out;
}

function parseSamsungList_(html) {
  const out = [];
  html.split(/<li>/).slice(1).forEach(chunk => {
    const seqRaw = (chunk.match(/<a[^>]+data-value="([\d,]+)"/) || [])[1];
    if (!seqRaw) return;
    const seq = seqRaw.replace(/,/g, '');
    const pick = rx => stripTags_((chunk.match(rx) || [])[1] || '');
    const period = pick(/class="period"[^>]*>([\s\S]*?)<\/span>/);
    const career = pick(/class="info"[^>]*>\s*<span>([\s\S]*?)<\/span>/);
    const tasks = [];
    chunk.replace(/class="flag grey"[^>]*>([\s\S]*?)<\/span>/g, (_, t) => { tasks.push(stripTags_(t)); return ''; });
    const title = pick(/class="title"[^>]*>([\s\S]*?)<\/h3>/);
    out.push({
      seq,
      url: `${SAMSUNG_ORIGIN}/hr/?no=${seq}`,
      title,
      company: pick(/class="company"[^>]*>([\s\S]*?)<\/p>/),
      deadline: (period.split('~')[1] || '').trim(),
      extra: [career, period, tasks.join(', ')].filter(Boolean).join(' / '),
      matchText: [title].concat(tasks).join(' '),
    });
  });
  return out;
}

function detailSamsung_(item) {
  const json = JSON.parse(fetchHtml_(`${SAMSUNG_ORIGIN}/recruit/detail.data?seqno=${item.seq}&strCode=`, {
    headers: { 'User-Agent': UA, Referer: SAMSUNG_ORIGIN + '/hr/' },
  }));
  if (!json.success) return '';
  return samsungDetailText_(json.data);
}

/** 삼성 상세 JSON → AI에 넘길 텍스트 (Python 수집기와 같은 형식) */
function samsungDetailText_(data) {
  const r = data.result || {};
  const t = s => htmlToText_(String(s || '').replace(/\n/g, '<br>'));
  const fmt = d => String(d || '').replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2}).*/, '$1-$2-$3 $4:$5');
  const parts = [
    `기업: ${r.cmpNameKr || ''}`,
    `공고: ${r.title || ''}`,
    `접수기간: ${fmt(r.startdate)} ~ ${fmt(r.enddate)}`,
    r.qlfctKr ? `[공통 지원자격]\n${t(r.qlfctKr)}` : '',
  ];
  (data.items || []).forEach((it, i) => {
    parts.push([
      `[모집직무 ${i + 1}] ${it.titleKr || ''}`,
      it.taskKr ? `· 담당업무\n${t(it.taskKr)}` : '',
      it.qlfctKr ? `· 지원자격\n${t(it.qlfctKr)}` : '',
      it.favorKr ? `· 우대사항\n${t(it.favorKr)}` : '',
      it.explnKr ? `· 설명\n${t(it.explnKr)}` : '',
      it.memoKr ? `· 참고사항\n${t(it.memoKr)}` : '',
    ].filter(Boolean).join('\n'));
  });
  if (r.stepKr) parts.push(`[전형절차]\n${t(r.stepKr)}`);
  if (r.etcKr) parts.push(`[기타]\n${t(r.etcKr)}`);
  return parts.filter(Boolean).join('\n\n');
}

// ─── 모듈 5: 일반 사이트 (키워드가 들어간 링크) ──────────────────────────────
function parseGenericList_(base, html) {
  const out = [];
  const seen = new Set();
  anchors_(html, base).forEach(a => {
    if (a.text.length < 4 || a.text.length > 150 || !/^https?:/.test(a.href)) return;
    const url = normUrl_(a.href);
    if (seen.has(url) || url === normUrl_(base)) return;
    seen.add(url);
    out.push({ url, title: a.text });
  });
  return out;
}
