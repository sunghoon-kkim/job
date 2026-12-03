/* 채용 매칭 대시보드 — 서버 없이 data/jobs.json을 읽어 렌더링 */
(() => {
  "use strict";

  const DATA_URL = "data/jobs.json";
  const STATE_KEY = "jobdash.state.v1";     // 공고별 관심/지원/숨김
  const FILTER_KEY = "jobdash.filters.v1";  // 마지막 필터 설정
  const REC_THRESHOLD = 80;

  // ── 저장소 (localStorage, 실패해도 동작)
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
      catch { return fallback; }
    },
    set(key, val) {
      try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* 저장 불가 환경 */ }
    },
  };

  const defaultFilters = {
    tab: "all", q: "", sort: "score", minScore: 0, shift: "all",
    regions: [], excludeHidden: true, includeClosed: false, onlyNew: false,
  };
  let filters = { ...defaultFilters, ...store.get(FILTER_KEY, {}) };
  filters.onlyNew = false;
  let userState = store.get(STATE_KEY, {});
  let jobs = [];
  let meta = {};

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];

  // ── 날짜 (항상 한국 시간 기준)
  const kstDate = (d = new Date()) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d); // YYYY-MM-DD
  const TODAY = kstDate();
  const dayDiff = (iso) => Math.round((Date.parse(iso) - Date.parse(TODAY)) / 86400000);
  const fmtDateTime = (iso) => {
    if (!iso) return "-";
    const d = new Date(iso);
    return new Intl.DateTimeFormat("ko-KR", {
      timeZone: "Asia/Seoul", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit",
    }).format(d);
  };

  const st = (id) => userState[id] || {};
  function setFlag(id, key) {
    const cur = { ...st(id) };
    cur[key] = !cur[key];
    if (key === "applied" && cur.applied) cur.appliedAt = new Date().toISOString();
    if (!cur.fav && !cur.applied && !cur.hidden) delete userState[id];
    else userState[id] = cur;
    store.set(STATE_KEY, userState);
    render();
  }

  // ── 데이터 로드
  async function load() {
    $("#loadError").hidden = true;
    try {
      const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      jobs = Array.isArray(data.jobs) ? data.jobs : [];
      meta = data.meta || {};
    } catch (e) {
      const local = location.protocol === "file:";
      $("#loadError").hidden = false;
      $("#loadError").textContent = local
        ? "파일을 직접 열면 브라우저 보안 때문에 데이터를 읽을 수 없습니다. 폴더에서 'python -m http.server 8000' 실행 후 http://localhost:8000 으로 접속하세요."
        : `jobs.json을 불러오지 못했습니다 (${e.message}).`;
      jobs = [];
    }
    $("#sampleNotice").hidden = !jobs.some((j) => j.sample);
    $("#updatedAt").textContent = meta.updated_at
      ? `마지막 수집 ${fmtDateTime(meta.updated_at)} · 진행 중 ${meta.open ?? "-"}건`
      : "수집 기록 없음";
    buildRegionChips();
    renderRunInfo();
    render();
  }

  // ── 필터링
  function passes(j, opts = {}) {
    const s = st(j.id);
    const tab = opts.tab ?? filters.tab;
    if (tab === "fav" && !s.fav) return false;
    if (tab === "applied" && !s.applied) return false;
    if (tab === "hidden" && !s.hidden) return false;
    if (tab !== "hidden" && filters.excludeHidden && s.hidden) return false;
    if (!filters.includeClosed && j.status === "closed" && tab === "all") return false;
    if (opts.skipDetail) return true;
    if (filters.onlyNew && kstDate(new Date(j.first_seen)) !== TODAY) return false;
    if (filters.minScore > 0 && (j.score ?? -1) < filters.minScore) return false;
    if (filters.shift !== "all" && (j.work_schedule || "미상") !== filters.shift) return false;
    if (filters.regions.length && !filters.regions.includes(j.region || "미상")) return false;
    if (filters.q) {
      const hay = [j.company, j.title, j.location, j.source, ...(j.summary || []), ...(j.strengths || [])]
        .join(" ").toLowerCase();
      if (!filters.q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w))) return false;
    }
    return true;
  }

  function sorter(a, b) {
    const closed = (a.status === "closed") - (b.status === "closed");
    if (closed) return closed;
    if (filters.sort === "deadline") {
      const da = a.deadline ? Date.parse(a.deadline) : Infinity;
      const db = b.deadline ? Date.parse(b.deadline) : Infinity;
      if (da !== db) return da - db;
      return (b.score ?? -1) - (a.score ?? -1);
    }
    if (filters.sort === "recent") return (b.first_seen || "").localeCompare(a.first_seen || "");
    return (b.score ?? -1) - (a.score ?? -1) || (a.deadline || "9").localeCompare(b.deadline || "9");
  }

  // ── 렌더링
  function render() {
    store.set(FILTER_KEY, { ...filters, onlyNew: false });
    syncControls();
    renderStats();

    const list = jobs.filter((j) => passes(j)).sort(sorter);
    const box = $("#list");
    box.replaceChildren();
    if (!list.length) {
      const p = document.createElement("p");
      p.className = "empty";
      p.textContent = jobs.length ? "조건에 맞는 공고가 없습니다." : "아직 수집된 공고가 없습니다.";
      box.append(p);
    } else {
      const frag = document.createDocumentFragment();
      list.forEach((j) => frag.append(card(j)));
      box.append(frag);
    }
    $("#resultCount").textContent = `${list.length}건 표시` + (filters.onlyNew ? " · 오늘 추가된 공고만" : "");
  }

  function renderStats() {
    const open = jobs.filter((j) => j.status === "open");
    const visibleOpen = open.filter((j) => !st(j.id).hidden);
    $("#statNew").textContent = jobs.filter((j) => kstDate(new Date(j.first_seen)) === TODAY).length;
    $("#statRec").textContent = visibleOpen.filter((j) => (j.score ?? 0) >= REC_THRESHOLD).length;
    $("#statFav").textContent = jobs.filter((j) => st(j.id).fav).length;
    $("#statApplied").textContent = jobs.filter((j) => st(j.id).applied).length;
    $("#recThreshold").textContent = `(${REC_THRESHOLD}점↑)`;
    $$(".stat").forEach((b) => b.classList.toggle("active-q", b.dataset.quick === "new" && filters.onlyNew));

    const counts = {
      all: jobs.filter((j) => passes(j, { tab: "all", skipDetail: true })).length,
      fav: jobs.filter((j) => st(j.id).fav).length,
      applied: jobs.filter((j) => st(j.id).applied).length,
      hidden: jobs.filter((j) => st(j.id).hidden).length,
    };
    $$("#tabs button").forEach((b) => {
      const label = { all: "전체", fav: "관심", applied: "지원완료", hidden: "숨김" }[b.dataset.tab];
      b.innerHTML = `${label}<span class="n">${counts[b.dataset.tab]}</span>`;
    });
  }

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  function section(cls, heading, items) {
    if (!items || !items.length) return null;
    const s = el("div", `sec ${cls}`);
    s.append(el("h4", null, heading));
    const ul = el("ul");
    items.forEach((t) => ul.append(el("li", null, t)));
    s.append(ul);
    return s;
  }

  function ddayInfo(j) {
    if (j.status === "closed") return { text: "마감", cls: "closed" };
    if (j.deadline) {
      const d = dayDiff(j.deadline);
      if (d < 0) return { text: "마감", cls: "closed" };
      if (d === 0) return { text: "D-Day", cls: "urgent" };
      return { text: `D-${d}`, cls: d <= 3 ? "urgent" : d <= 7 ? "soon" : "" };
    }
    if (/상시|채용\s*시|수시/.test(j.deadline_text || "")) return { text: "상시", cls: "" };
    return { text: "마감일 미상", cls: "" };
  }

  function card(j) {
    const node = $("#cardTpl").content.firstElementChild.cloneNode(true);
    const s = st(j.id);
    node.classList.toggle("is-hidden", !!s.hidden);
    node.classList.toggle("is-applied", !!s.applied);
    node.classList.toggle("is-closed", j.status === "closed");

    // 점수
    const sc = $(".score", node);
    if (typeof j.score === "number") {
      $("b", sc).textContent = j.score;
      sc.classList.add(j.score >= 80 ? "s-high" : j.score >= 60 ? "s-mid" : j.score >= 40 ? "s-low" : "s-bad");
    } else {
      $("b", sc).textContent = "대기";
      $("span", sc).textContent = "";
      sc.classList.add("s-none");
    }

    // 기업명 + 배지
    const comp = $(".company", node);
    comp.append(el("span", null, j.company || "기업명 미상"));
    if (kstDate(new Date(j.first_seen)) === TODAY) comp.append(el("span", "badge new", "NEW"));
    comp.append(el("span", "badge src", j.source || ""));
    if (j.alt_urls && j.alt_urls.length) comp.append(el("span", "badge src", `+${j.alt_urls.length}곳`));

    $(".title", node).textContent = j.title || "(제목 없음)";

    // 메타 태그
    const meta = $(".meta", node);
    if (j.location) meta.append(el("span", "tag", `📍 ${j.location}`));
    if (j.work_schedule === "교대") meta.append(el("span", "tag shift", "교대근무"));
    else if (j.work_schedule === "상근") meta.append(el("span", "tag day", "주간 상근"));
    if (j.employment_type) meta.append(el("span", "tag", j.employment_type));
    if (j.experience) meta.append(el("span", "tag", j.experience));

    const dd = ddayInfo(j);
    const ddEl = $(".dday", node);
    ddEl.textContent = dd.text;
    if (dd.cls) ddEl.classList.add(dd.cls);
    if (j.deadline) ddEl.title = `마감 ${j.deadline}`;

    // 본문
    const body = $(".card-body", node);
    if (j.analysis && j.analysis.status !== "done") {
      body.append(el("div", "pending",
        j.analysis.status === "error"
          ? "AI 분석에 실패해 다음 수집 때 다시 시도합니다."
          : "AI 분석 대기 중입니다. 다음 수집 때 분석됩니다."));
    } else {
      [section("summary", "AI 핵심 요약", j.summary),
       section("strengths", "내 강점 매칭 포인트", j.strengths),
       section("warnings", "주의 · 미달 요건", j.warnings)]
        .filter(Boolean).forEach((x) => body.append(x));
      if (j.confidence === "low") body.append(el("div", "lowconf", "※ 공고 본문 정보가 부족해 분석 정확도가 낮을 수 있습니다."));
      if (j.analysis && j.analysis.engine === "rule") body.append(el("div", "lowconf", "※ AI 없이 키워드 규칙으로 계산한 참고 점수입니다."));
    }

    // 버튼
    const a = $("a.btn", node);
    a.href = j.url;
    $$("[data-act]", node).forEach((b) => {
      const key = b.dataset.act;
      b.classList.toggle("on", !!s[key]);
      if (key === "fav") b.textContent = s.fav ? "★ 관심" : "☆ 관심";
      if (key === "applied") b.textContent = s.applied ? "✓ 지원완료" : "지원완료";
      if (key === "hidden") b.textContent = s.hidden ? "숨김 해제" : "숨김";
      b.addEventListener("click", () => setFlag(j.id, key));
    });
    return node;
  }

  function buildRegionChips() {
    const box = $("#regionChips");
    box.replaceChildren();
    const counts = {};
    jobs.filter((j) => j.status === "open").forEach((j) => {
      const r = j.region || "미상";
      counts[r] = (counts[r] || 0) + 1;
    });
    const order = ["화성", "평택", "수원", "안산", "오산", "천안·아산", "기타", "미상"];
    const regions = Object.keys(counts).sort((a, b) =>
      (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
    filters.regions = filters.regions.filter((r) => counts[r]);
    const all = el("button", "chip", "근무지 전체");
    all.addEventListener("click", () => { filters.regions = []; render(); });
    box.append(all);
    regions.forEach((r) => {
      const c = el("button", "chip", r);
      c.dataset.region = r;
      c.append(el("span", "n", counts[r]));
      c.addEventListener("click", () => {
        const i = filters.regions.indexOf(r);
        if (i >= 0) filters.regions.splice(i, 1); else filters.regions.push(r);
        render();
      });
      box.append(c);
    });
  }

  function syncControls() {
    $$("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === filters.tab));
    $$("#shiftSeg button").forEach((b) => b.classList.toggle("active", b.dataset.v === filters.shift));
    $$("#regionChips .chip").forEach((c) =>
      c.classList.toggle("active", c.dataset.region ? filters.regions.includes(c.dataset.region) : !filters.regions.length));
    if ($("#q").value !== filters.q) $("#q").value = filters.q;
    $("#sort").value = filters.sort;
    $("#minScore").value = String(filters.minScore);
    $("#excludeHidden").checked = filters.excludeHidden;
    $("#includeClosed").checked = filters.includeClosed;
  }

  function renderRunInfo() {
    const box = $("#runInfo");
    box.replaceChildren();
    const lr = meta.last_run;
    if (!lr) { box.textContent = "실행 기록이 없습니다."; return; }
    const usageText = meta.provider === "gemini"
      ? `AI 호출 이번 실행 ${lr.run_calls ?? 0}회 / 이번 달 ${lr.month_calls ?? 0}회 (${meta.model}, 무료 티어)`
      : `AI 비용 이번 실행 $${(lr.run_cost_usd || 0).toFixed(4)} / 이번 달 $${(lr.month_cost_usd || 0).toFixed(4)} (${meta.model || "-"})`;
    const p = el("p", null,
      `마지막 실행: 신규 ${lr.new}건 · 분석 ${lr.analyzed}건 · 오류 ${lr.errors}건 · 분석 대기 ${lr.pending}건 · ${usageText}`);
    box.append(p);
    const t = el("table");
    t.innerHTML = "<thead><tr><th>수집 대상</th><th>발견</th><th>신규</th><th>상태</th></tr></thead>";
    const tb = el("tbody");
    (lr.targets || []).forEach((x) => {
      const tr = el("tr");
      tr.append(el("td", null, x.name), el("td", "num", x.found), el("td", "num", x.new),
        el("td", x.ok ? "ok" : "err", x.ok ? "정상" : x.error || "오류"));
      tb.append(tr);
    });
    t.append(tb);
    box.append(t);
  }

  // ── 이벤트
  function bind() {
    $$("#tabs button").forEach((b) => b.addEventListener("click", () => { filters.tab = b.dataset.tab; render(); }));
    $$("#shiftSeg button").forEach((b) => b.addEventListener("click", () => { filters.shift = b.dataset.v; render(); }));
    let t;
    $("#q").addEventListener("input", (e) => { clearTimeout(t); t = setTimeout(() => { filters.q = e.target.value.trim(); render(); }, 150); });
    $("#sort").addEventListener("change", (e) => { filters.sort = e.target.value; render(); });
    $("#minScore").addEventListener("change", (e) => { filters.minScore = Number(e.target.value); render(); });
    $("#excludeHidden").addEventListener("change", (e) => { filters.excludeHidden = e.target.checked; render(); });
    $("#includeClosed").addEventListener("change", (e) => { filters.includeClosed = e.target.checked; render(); });
    $("#reloadBtn").addEventListener("click", load);

    $$(".stat").forEach((b) => b.addEventListener("click", () => {
      const q = b.dataset.quick;
      if (q === "new") { filters.onlyNew = !filters.onlyNew; filters.tab = "all"; }
      if (q === "rec") { filters.tab = "all"; filters.minScore = REC_THRESHOLD; filters.sort = "score"; filters.onlyNew = false; }
      if (q === "fav") filters.tab = "fav";
      if (q === "applied") filters.tab = "applied";
      render();
    }));

    $("#exportBtn").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), state: userState }, null, 1)],
        { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `job-dashboard-state-${TODAY}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    $("#importFile").addEventListener("change", async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        const incoming = data.state || data;
        userState = { ...userState, ...incoming };
        store.set(STATE_KEY, userState);
        render();
      } catch {
        $("#loadError").hidden = false;
        $("#loadError").textContent = "백업 파일 형식이 올바르지 않습니다.";
      }
      e.target.value = "";
    });
  }

  bind();
  load();
})();
