#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
채용공고 자동 수집 + AI(Gemini 또는 Claude) 매칭 스크립트
================================================

흐름: targets.json 대상 수집 → URL 기준 중복 제외 → 새 공고 상세 본문 수집
      → AI가 profile.json 기준으로 채점·요약 → data/jobs.json 누적 저장

사용법
  python scripts/fetch_jobs.py                 # 전체 실행
  python scripts/fetch_jobs.py --no-ai         # AI 없이 규칙 기반 점수 (테스트용, 비용 0)
  python scripts/fetch_jobs.py --target 사람인  # 이름에 '사람인'이 들어간 대상만
  python scripts/fetch_jobs.py --reanalyze     # 진행 중인 공고 전부 재분석 (프로필 수정 후)
  python scripts/fetch_jobs.py --dry-run       # 파일 저장 안 함

환경변수
  GEMINI_API_KEY       Google AI Studio 키 (무료 티어 사용 가능)
  ANTHROPIC_API_KEY    Claude API 키 (유료)
  AI_PROVIDER          gemini | claude | none  (비우면 설정된 키를 보고 자동 선택, Gemini 우선)
  GEMINI_MODEL         기본 gemini-2.5-flash
  GEMINI_MIN_INTERVAL_SEC  Gemini 호출 사이 최소 간격(초), 기본 7 (무료 티어 분당 한도 대비)
  CLAUDE_MODEL         기본 claude-haiku-5-5
  MAX_ANALYZE_PER_RUN  1회 실행당 최대 분석 건수 (기본 40)
  MONTHLY_BUDGET_USD   (Claude 전용) 월 AI 비용 상한, 넘으면 분석을 멈추고 '분석 대기'로 둠 (기본 3)
  RETENTION_DAYS       마감 후 이 일수가 지나면 jobs.json에서 삭제 (기본 90)
  PROFILE_JSON         profile.json 대신 쓸 JSON 문자열 (공개 저장소에서 이력 숨길 때)
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import logging
import os
import re
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urljoin

import requests
from bs4 import BeautifulSoup

# ──────────────────────────────────────────────────────────────
# 기본 설정
# ──────────────────────────────────────────────────────────────
KST = timezone(timedelta(hours=9))
ROOT = Path(__file__).resolve().parent.parent
PROFILE_FILE = ROOT / "config" / "profile.json"
TARGETS_FILE = ROOT / "config" / "targets.json"
DATA_FILE = ROOT / "data" / "jobs.json"

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

DEFAULT_MODEL = "claude-haiku-5-5"          # Claude 사용 시
DEFAULT_GEMINI_MODEL = "gemini-2.5-flash"   # Gemini 사용 시
# USD / 100만 토큰 (입력, 출력). 공식 가격표 기준, 바뀌면 여기만 수정
PRICES = {
    "claude-haiku-5-5": (0.10, 0.50),
    "claude-sonnet-5-5": (2.00, 10.00),
    "claude-opus-5-5": (4.00, 20.00),
}

MAX_TEXT_CHARS = 12000        # AI에 넘길 본문 최대 길이
MIN_TEXT_FOR_NO_IMAGES = 400  # 본문이 이보다 짧으면 이미지 공고로 보고 이미지 첨부
MAX_IMAGES = 3
MAX_IMAGE_SEGMENTS = 6
MAX_IMAGE_BYTES = 3_500_000
MAX_ATTEMPTS = 3              # 분석 실패 시 재시도 횟수 (실행 회차 기준)

SARAMIN_DETAIL_SELECTORS = [".jv_header", ".jv_summary", ".jv_howto", ".user_content"]

SHIFT_RX = re.compile(r"(\d\s*조\s*\d\s*교대|[234]\s*교대|교대\s*근무|교대제|교대조|야간\s*교대|순환\s*근무)")
DAY_RX = re.compile(r"(주간\s*(상근|근무)|상근직|주\s*5일|09:00\s*~\s*18:00|08:\d0\s*~\s*17:\d0)")

log = logging.getLogger("jobs")


# ──────────────────────────────────────────────────────────────
# 유틸
# ──────────────────────────────────────────────────────────────
def now_kst() -> datetime:
    return datetime.now(KST).replace(microsecond=0)


def today_kst() -> date:
    return now_kst().date()


def clean(s: str | None) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def norm_key(s: str | None) -> str:
    s = (s or "").lower()
    s = re.sub(r"\(주\)|㈜|주식회사|\(유\)|유한회사", "", s)
    return re.sub(r"[^0-9a-z가-힣]", "", s)


def sha(s: str, n: int = 12) -> str:
    return hashlib.sha1(s.encode("utf-8")).hexdigest()[:n]


def load_json(path: Path, default=None):
    if not path.exists():
        return default
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def load_profile() -> dict:
    raw = os.environ.get("PROFILE_JSON", "").strip()
    if raw:
        log.info("프로필: PROFILE_JSON 환경변수 사용")
        return json.loads(raw)
    return load_json(PROFILE_FILE, {})


def parse_deadline(text: str | None, ref: date) -> tuple[date | None, str]:
    """마감 문자열 → (날짜, 종류). 종류: date | rolling(상시) | unknown"""
    t = clean(text)
    if not t:
        return None, "unknown"
    if re.search(r"상시|채용\s*시|수시|충원\s*시", t):
        return None, "rolling"
    if "오늘마감" in t.replace(" ", ""):
        return ref, "date"
    if "내일마감" in t.replace(" ", ""):
        return ref + timedelta(days=1), "date"
    m = re.search(r"(20\d{2})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})", t)
    if m:
        try:
            return date(int(m[1]), int(m[2]), int(m[3])), "date"
        except ValueError:
            pass
    m = re.search(r"(\d{1,2})\s*[./월]\s*(\d{1,2})", t)
    if m:
        try:
            d = date(ref.year, int(m[1]), int(m[2]))
            if d < ref - timedelta(days=60):   # 12월에 본 '~01/10' → 내년
                d = date(ref.year + 1, d.month, d.day)
            return d, "date"
        except ValueError:
            pass
    m = re.search(r"D\s*-\s*(\d{1,3})", t, re.I)
    if m:
        return ref + timedelta(days=int(m[1])), "date"
    return None, "unknown"


def region_of(location: str, preferred: list[str]) -> str:
    loc = location or ""
    if not loc:
        return "미상"
    for p in preferred:
        if p in loc:
            return "천안·아산" if p in ("천안", "아산") else p
    return "기타"


def detect_shift(text: str) -> str:
    if SHIFT_RX.search(text or ""):
        return "교대"
    if DAY_RX.search(text or ""):
        return "상근"
    return "미상"


# ──────────────────────────────────────────────────────────────
# 네트워크 (requests + 필요 시 Playwright)
# ──────────────────────────────────────────────────────────────
class Fetcher:
    def __init__(self, delay: float = 1.5):
        self.delay = delay
        self._last = 0.0
        self.s = requests.Session()
        self.s.headers.update({
            "User-Agent": UA,
            "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        })
        self._pw = self._browser = self._ctx = None

    def _wait(self):
        gap = time.time() - self._last
        if gap < self.delay:
            time.sleep(self.delay - gap)
        self._last = time.time()

    def get(self, url: str, render: str = "requests", referer: str | None = None) -> str | None:
        self._wait()
        if render == "playwright":
            return self._pw_get(url)
        try:
            r = self.s.get(url, timeout=20, headers={"Referer": referer} if referer else None)
            r.raise_for_status()
            if not r.encoding or r.encoding.lower() == "iso-8859-1":
                r.encoding = r.apparent_encoding
            return r.text
        except requests.RequestException as e:
            log.warning("  요청 실패 %s (%s)", url, e)
            return None

    def get_bytes(self, url: str, referer: str | None = None) -> tuple[bytes, str] | None:
        self._wait()
        try:
            r = self.s.get(url, timeout=20, headers={"Referer": referer} if referer else None)
            r.raise_for_status()
            ctype = r.headers.get("Content-Type", "").split(";")[0].strip().lower()
            if not ctype.startswith("image/") or len(r.content) > 15_000_000:
                return None
            return r.content, ctype
        except requests.RequestException:
            return None

    def _pw_get(self, url: str) -> str | None:
        try:
            if self._browser is None:
                from playwright.sync_api import sync_playwright
                self._pw = sync_playwright().start()
                self._browser = self._pw.chromium.launch(headless=True)
                self._ctx = self._browser.new_context(user_agent=UA, locale="ko-KR",
                                                      viewport={"width": 1366, "height": 900})
            page = self._ctx.new_page()
            try:
                page.goto(url, wait_until="domcontentloaded", timeout=45000)
                try:
                    page.wait_for_load_state("networkidle", timeout=15000)
                except Exception:
                    pass
                page.wait_for_timeout(1500)
                return page.content()
            finally:
                page.close()
        except Exception as e:
            log.warning("  Playwright 실패 %s (%s)", url, e)
            return None

    def close(self):
        try:
            if self._browser:
                self._browser.close()
            if self._pw:
                self._pw.stop()
        except Exception:
            pass


def _soup(html: str) -> BeautifulSoup:
    return BeautifulSoup(html, "lxml")


def html_to_text(html: str, selectors: list[str] | None = None) -> str:
    soup = _soup(html)
    for t in soup(["script", "style", "noscript", "svg", "iframe", "form", "button"]):
        t.decompose()
    nodes = []
    for sel in selectors or []:
        nodes.extend(soup.select(sel))
    if not nodes:
        for t in soup(["header", "footer", "nav"]):
            t.decompose()
        nodes = [soup.body or soup]
    lines = []
    for n in nodes:
        for line in n.get_text("\n").splitlines():
            line = clean(line)
            if line:
                lines.append(line)
    return "\n".join(lines)


def html_images(html: str, base: str, selectors: list[str] | None = None) -> list[str]:
    soup = _soup(html)
    roots = []
    for sel in selectors or []:
        roots.extend(soup.select(sel))
    roots = roots or [soup]
    urls = []
    for r in roots:
        for img in r.find_all("img"):
            src = img.get("src") or img.get("data-src") or img.get("data-original") or ""
            if not src or src.startswith("data:"):
                continue
            low = src.lower()
            if any(k in low for k in ("logo", "icon", "btn", "banner", "blank", "spacer", "sns", "share")):
                continue
            w = img.get("width")
            if w and str(w).isdigit() and int(w) < 200:
                continue
            u = urljoin(base, src)
            if u not in urls:
                urls.append(u)
    return urls


def prepare_image_blocks(raw: bytes, ctype: str) -> list[dict]:
    """세로로 긴 공고 이미지는 잘라서 여러 장으로 (글자가 뭉개지지 않게)."""
    try:
        from PIL import Image
        im = Image.open(io.BytesIO(raw))
        im = im.convert("RGB")
        w, h = im.size
        if w > 1400:
            im = im.resize((1400, int(h * 1400 / w)))
            w, h = im.size
        seg_h = int(w * 1.6)
        pieces = []
        for top in range(0, h, seg_h):
            pieces.append(im.crop((0, top, w, min(h, top + seg_h))))
            if len(pieces) >= MAX_IMAGE_SEGMENTS:
                break
        out = []
        for p in pieces:
            buf = io.BytesIO()
            p.save(buf, "JPEG", quality=82)
            if buf.tell() <= MAX_IMAGE_BYTES:
                out.append(_img_block(buf.getvalue(), "image/jpeg"))
        return out
    except Exception:
        if ctype in ("image/jpeg", "image/png", "image/gif", "image/webp") and len(raw) <= MAX_IMAGE_BYTES:
            return [_img_block(raw, ctype)]
        return []


def _img_block(data: bytes, media_type: str) -> dict:
    return {"type": "image", "source": {"type": "base64", "media_type": media_type,
                                        "data": base64.b64encode(data).decode("ascii")}}


# ──────────────────────────────────────────────────────────────
# 목록 수집기 (mode 별)
# ──────────────────────────────────────────────────────────────
def collect_saramin(html: str, target: dict) -> list[dict]:
    soup = _soup(html)
    out = []
    for item in soup.select("div.item_recruit"):
        a = item.select_one(".job_tit a")
        if not a:
            continue
        rec = item.get("value") or ""
        if not rec:
            m = re.search(r"rec_idx=(\d+)", a.get("href", ""))
            rec = m.group(1) if m else ""
        if not rec:
            continue
        corp = item.select_one(".corp_name a") or item.select_one(".corp_name")
        conds = [clean(x.get_text(" ")) for x in item.select(".job_condition span")]
        sector = item.select_one(".job_sector")
        date_el = item.select_one(".job_date .date") or item.select_one(".job_date")
        out.append({
            "id": f"saramin:{rec}",
            "url": f"https://www.saramin.co.kr/zf_user/jobs/relay/view?rec_idx={rec}",
            "title": clean(a.get("title") or a.get_text(" ")),
            "company": clean(corp.get_text(" ")) if corp else "",
            "location": conds[0] if conds else "",
            "deadline_text": clean(date_el.get_text(" ")) if date_el else "",
            "extra_text": " / ".join([c for c in conds] + ([clean(sector.get_text(" "))] if sector else [])),
            "detail_urls": [
                f"https://www.saramin.co.kr/zf_user/jobs/relay/view?rec_idx={rec}",
                f"https://www.saramin.co.kr/zf_user/jobs/relay/view-detail?rec_idx={rec}",
            ],
            "detail_selectors": SARAMIN_DETAIL_SELECTORS,
        })
    return out


def collect_links(html: str, target: dict) -> list[dict]:
    soup = _soup(html)
    rx = re.compile(target["link_regex"])
    prefix = target.get("id_prefix") or norm_key(target.get("source")) or "site"
    groups: dict[str, dict] = {}
    for a in soup.find_all("a", href=True):
        href = urljoin(target["url"], a["href"])
        m = rx.search(href)
        if not m:
            continue
        jid = m.group(1)
        g = groups.setdefault(jid, {"texts": [], "ctx": ""})
        text = clean(a.get_text(" "))
        if text:
            g["texts"].append(text)
        if not g["ctx"]:
            node = a.parent
            for _ in range(5):
                if node is None:
                    break
                ctx = clean(node.get_text(" "))
                if len(ctx) > len(text) + 15:
                    g["ctx"] = ctx[:400]
                    break
                node = node.parent
    out = []
    for jid, g in groups.items():
        texts = [t for t in g["texts"] if len(t) >= 4]
        if not texts:
            continue
        canonical = target.get("canonical_url", "{id}").format(id=jid)
        out.append({
            "id": f"{prefix}:{jid}",
            "url": canonical,
            "title": max(texts, key=len)[:150],
            "company": "",
            "location": "",
            "deadline_text": "",
            "extra_text": g["ctx"],
            "detail_urls": [u.format(id=jid) for u in target.get("detail_urls", [canonical])],
            "detail_selectors": target.get("detail_selectors"),
        })
    return out


def collect_ai_list(html: str, target: dict, ai: "BaseAnalyzer | None") -> list[dict]:
    text = html_to_text(html)[:15000]
    keywords = target.get("keywords") or []
    if keywords and not any(k.lower() in text.lower() for k in keywords):
        log.info("  관련 키워드가 페이지에 없음 → 건너뜀")
        return []
    soup = _soup(html)
    anchors = []
    for a in soup.find_all("a", href=True):
        t = clean(a.get_text(" "))
        href = urljoin(target["url"], a["href"])
        if len(t) >= 4 and href.startswith("http"):
            anchors.append({"text": t[:120], "url": href})
    anchors = anchors[:300]

    if ai:
        items = ai.extract_list(target, text, anchors)
    else:  # AI 없을 때: 키워드가 든 링크만
        items = [{"title": a["text"], "url": a["url"], "deadline": "", "location": "", "snippet": ""}
                 for a in anchors if any(k.lower() in a["text"].lower() for k in keywords)]

    prefix = norm_key(target.get("source")) or "portal"
    valid_urls = {a["url"] for a in anchors}
    out = []
    for it in items:
        title = clean(it.get("title"))
        if not title:
            continue
        url = clean(it.get("url"))
        real = url in valid_urls and url.rstrip("/") != target["url"].rstrip("/")
        if not real:
            url = f"{target['url']}#job-{sha(title, 10)}"
        out.append({
            "id": f"{prefix}:{sha(url)}",
            "url": url,
            "title": title,
            "company": target.get("company") or target.get("source", ""),
            "location": clean(it.get("location")),
            "deadline_text": clean(it.get("deadline")),
            "extra_text": clean(it.get("snippet")),
            "detail_urls": [url] if real else [],
            "detail_selectors": target.get("detail_selectors"),
        })
    return out


# ──────────────────────────────────────────────────────────────
# Claude 분석기
# ──────────────────────────────────────────────────────────────
class BudgetExceeded(Exception):
    """비용 상한/무료 한도 때문에 이번 실행에서는 더 분석할 수 없을 때."""


class BaseAnalyzer:
    """프롬프트·스키마는 공통, 실제 API 호출(_call)만 엔진별로 다르다."""
    provider = ""

    def __init__(self, model: str, profile: dict, usage: dict):
        self.model = model
        self.profile = profile
        self.usage = usage          # db["meta"]["usage"] (월별 누적, 참조로 갱신)
        self.disabled = False
        self.run_cost = 0.0
        self.run_calls = 0

    def _month(self) -> dict:
        key = now_kst().strftime("%Y-%m")
        return self.usage.setdefault(key, {"calls": 0, "input_tokens": 0, "output_tokens": 0, "cost_usd": 0.0})

    def _record_usage(self, in_tok: int, out_tok: int, cost: float) -> float:
        m = self._month()
        m["calls"] += 1
        m["input_tokens"] += in_tok
        m["output_tokens"] += out_tok
        m["cost_usd"] = round(m["cost_usd"] + cost, 5)
        self.run_cost += cost
        self.run_calls += 1
        return cost

    def _is_bad_request(self, e: Exception) -> bool:
        return False

    def _call(self, system: str, content: list, tool: dict) -> tuple[dict, float]:
        raise NotImplementedError

    # ── 공고 1건 분석
    def analyze(self, job: dict, text: str, images: list[dict]) -> dict:
        p = self.profile
        flag_ids = [e["id"] for e in p.get("exclusions", [])]
        tool = {
            "name": "record_job_analysis",
            "description": "채용공고를 지원자 프로필과 대조한 분석 결과를 기록한다.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "company": {"type": "string", "description": "기업명. 확인 불가면 빈 문자열"},
                    "title": {"type": "string", "description": "공고명(모집 직무가 드러나게 간결하게)"},
                    "location": {"type": "string", "description": "근무지. '경기 화성시' 수준. 확인 불가면 빈 문자열"},
                    "deadline": {"type": "string", "description": "접수 마감일 YYYY-MM-DD. 상시/채용시 마감/확인 불가면 빈 문자열"},
                    "deadline_text": {"type": "string", "description": "공고에 적힌 마감 표현 그대로(예: '채용시 마감', '12/20(금)')"},
                    "employment_type": {"type": "string", "description": "정규직/계약직/파견 등. 모르면 빈 문자열"},
                    "experience_required": {"type": "string", "description": "요구 경력. 예: '경력 3~7년', '신입·경력'"},
                    "work_schedule": {"type": "string", "enum": ["상근", "교대", "미상"]},
                    "score": {"type": "integer", "description": "적합도 0~100"},
                    "summary": {"type": "array", "items": {"type": "string"},
                                "description": "공고 핵심 요약 정확히 3줄 (담당업무/자격요건/근무조건 순서 권장, 각 60자 이내)"},
                    "strengths": {"type": "array", "items": {"type": "string"},
                                  "description": "지원자 이력 중 이 공고와 맞닿는 구체적 매칭 포인트 2~4개"},
                    "warnings": {"type": "array", "items": {"type": "string"},
                                 "description": "주의·미달 요건 0~4개 (필수 자격 미보유, 교대, 경력 과다 요구, 원거리 등)"},
                    "exclusion_flags": {"type": "array",
                                        "items": ({"type": "string", "enum": flag_ids} if flag_ids else {"type": "string"}),
                                        "description": "해당하는 제외 조건 ID. 없으면 빈 배열"},
                    "confidence": {"type": "string", "enum": ["high", "medium", "low"],
                                   "description": "공고 정보가 판단하기에 충분했는지"},
                },
                "required": ["company", "title", "location", "deadline", "deadline_text", "employment_type",
                             "experience_required", "work_schedule", "score", "summary", "strengths",
                             "warnings", "exclusion_flags", "confidence"],
            },
        }
        system = (
            "당신은 제조업 설비·유틸리티 분야 채용 매칭 분석가입니다. 주어진 채용공고를 지원자 프로필과 대조해 "
            "record_job_analysis 도구로만 답하세요.\n"
            "규칙:\n"
            "1. 공고에 실제로 적힌 내용만 근거로 삼고, 없는 정보는 추측하지 말고 빈 문자열 또는 '미상'으로 둡니다.\n"
            "2. 점수는 scoring_guide의 배점(직무 키워드 적합, 역량 매칭, 근무지, 경력 요건, 근무형태)을 합산해 0~100으로 매깁니다. "
            "직무가 설비/유틸리티와 무관하면(영업, 연구, 사무, 품질분석 전담 등) 30점 이하로 둡니다.\n"
            "3. '필수'와 '우대'를 엄격히 구분합니다. 환경기사 등은 '필수(미보유 시 지원 불가)'일 때만 ENV_ENGINEER_REQUIRED입니다.\n"
            "4. 경력 상한 없이 '7년 이상'처럼 최소 요구 연차가 7년 이상이면 OVER_EXPERIENCE입니다. '3~10년'처럼 범위에 4년이 포함되면 해당 없음.\n"
            "5. 2교대/3조2교대/4조3교대 등 교대 근무가 명시되면 work_schedule='교대', 주간 상근이 명시되면 '상근', 불명확하면 '미상'.\n"
            f"6. 오늘 날짜는 {today_kst().isoformat()} 입니다. 마감일이 오늘 이전이면 CLOSED 플래그를 넣습니다.\n"
            "7. 요약·강점·주의는 한국어로, 지원자가 바로 판단할 수 있게 구체적으로 씁니다(예: 'PW/WFI 운영 경험이 제약 수처리 담당과 직결')."
        )
        prof = {k: v for k, v in p.items() if not k.startswith("_")}
        meta = {
            "출처": job.get("source"),
            "목록상 기업명": job.get("company"),
            "목록상 공고명": job.get("title"),
            "목록상 근무지": job.get("location"),
            "목록상 마감": job.get("deadline_text"),
            "URL": job.get("url"),
        }
        content: list = [{
            "type": "text",
            "text": ("[지원자 프로필]\n" + json.dumps(prof, ensure_ascii=False, indent=1) +
                     "\n\n[공고 메타 정보]\n" + json.dumps(meta, ensure_ascii=False) +
                     "\n\n[공고 본문]\n" + (text or "(본문 텍스트 없음)") +
                     ("\n\n[참고] 본문이 이미지로 되어 있어 아래 이미지를 함께 첨부합니다." if images else "")),
        }]
        content.extend(images)
        try:
            data, cost = self._call(system, content, tool)
        except BudgetExceeded:
            raise
        except Exception as e:
            if images and self._is_bad_request(e):  # 이미지 문제면 텍스트만으로 재시도
                log.warning("  이미지 포함 요청 실패, 텍스트만 재시도 (%s)", e)
                data, cost = self._call(system, content[:1], tool)
            else:
                raise
        data["_cost"] = cost
        return data

    # ── 채용 포털 페이지에서 공고 목록 추출
    def extract_list(self, target: dict, page_text: str, anchors: list[dict]) -> list[dict]:
        tool = {
            "name": "record_job_list",
            "description": "채용 포털 페이지에서 찾은 관련 공고 목록을 기록한다.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": {"type": "string"},
                                "url": {"type": "string", "description": "링크 목록에 있는 URL 중 해당 공고의 것. 없으면 빈 문자열"},
                                "deadline": {"type": "string"},
                                "location": {"type": "string"},
                                "snippet": {"type": "string", "description": "페이지에 보이는 해당 공고 관련 문구 요약(200자 이내)"},
                            },
                            "required": ["title", "url", "deadline", "location", "snippet"],
                        },
                    }
                },
                "required": ["items"],
            },
        }
        system = ("채용 포털 페이지 텍스트와 링크 목록을 보고, 현재 모집 중인 공고 중 설비/유틸리티/공무/보전/동력/플랜트/"
                  "공조/수처리 등 지원자 관심 직무와 관련 있는 것만 골라 record_job_list 도구로 기록하세요. "
                  "관련 없는 직무(영업, 연구, SW 등)는 제외합니다. URL은 반드시 주어진 링크 목록에서만 고르세요.")
        text = (f"[관심 키워드] {', '.join(target.get('keywords', []))}\n"
                f"[희망 근무지] {', '.join(self.profile.get('preferred_locations', []))}\n\n"
                f"[페이지 텍스트]\n{page_text}\n\n[링크 목록]\n" +
                "\n".join(f"- {a['text']} | {a['url']}" for a in anchors))
        try:
            data, _ = self._call(system, [{"type": "text", "text": text}], tool)
            return data.get("items", [])[:40]
        except BudgetExceeded:
            raise
        except Exception as e:
            log.warning("  포털 목록 AI 추출 실패 (%s)", e)
            return []


class ClaudeAnalyzer(BaseAnalyzer):
    provider = "claude"

    def __init__(self, api_key: str, model: str, profile: dict, usage: dict, budget_usd: float):
        super().__init__(model, profile, usage)
        import anthropic
        self.anthropic = anthropic
        self.client = anthropic.Anthropic(api_key=api_key, max_retries=4, timeout=120)
        self.budget = budget_usd

    def _is_bad_request(self, e: Exception) -> bool:
        return isinstance(e, self.anthropic.BadRequestError)

    def _call(self, system: str, content: list, tool: dict):
        if self._month()["cost_usd"] >= self.budget:
            raise BudgetExceeded(f"이번 달 AI 비용이 상한 ${self.budget}에 도달")
        resp = self.client.messages.create(
            model=self.model, max_tokens=2000, system=system, tools=[tool],
            tool_choice={"type": "tool", "name": tool["name"]},
            messages=[{"role": "user", "content": content}],
        )
        pin, pout = PRICES.get(self.model, PRICES[DEFAULT_MODEL])
        u = resp.usage
        cost = self._record_usage(u.input_tokens, u.output_tokens,
                                  (u.input_tokens * pin + u.output_tokens * pout) / 1_000_000)
        for block in resp.content:
            if block.type == "tool_use":
                return block.input, cost
        raise ValueError("도구 호출 결과가 없음")


class GeminiAnalyzer(BaseAnalyzer):
    """Google Gemini (무료 티어 사용 가능). 구조화 JSON 출력으로 받는다."""
    provider = "gemini"

    def __init__(self, api_key: str, model: str, profile: dict, usage: dict):
        super().__init__(model, profile, usage)
        from google import genai
        from google.genai import errors, types
        self.errors, self.types = errors, types
        self.client = genai.Client(api_key=api_key)
        # 무료 티어는 분당 요청 수가 낮아서(모델별 5~10회 안팎) 호출 사이에 간격을 둔다
        self.min_interval = float(os.environ.get("GEMINI_MIN_INTERVAL_SEC", "7"))
        self._last_call = 0.0

    def _is_bad_request(self, e: Exception) -> bool:
        return isinstance(e, self.errors.APIError) and getattr(e, "code", None) == 400

    def _parts(self, content: list) -> list:
        parts = []
        for b in content:
            if b.get("type") == "text":
                parts.append(self.types.Part.from_text(text=b["text"]))
            elif b.get("type") == "image":
                src = b["source"]
                parts.append(self.types.Part.from_bytes(data=base64.b64decode(src["data"]),
                                                        mime_type=src["media_type"]))
        return parts

    def _call(self, system: str, content: list, tool: dict):
        cfg = dict(
            system_instruction=system + "\n\n(도구 호출이 아니라, 지정된 스키마에 맞는 JSON 객체 하나로만 답하세요.)",
            response_mime_type="application/json",
            response_json_schema=tool["input_schema"],
            temperature=0.2,
            max_output_tokens=4096,
        )
        if self.model.startswith("gemini-2.5-flash"):
            cfg["thinking_config"] = self.types.ThinkingConfig(thinking_budget=0)   # 생각 토큰 끄기(속도·한도 절약)
        config = self.types.GenerateContentConfig(**cfg)
        contents = self._parts(content)

        resp = None
        for attempt in range(1, 5):
            wait_gap = self.min_interval - (time.time() - self._last_call)
            if wait_gap > 0:
                time.sleep(wait_gap)
            self._last_call = time.time()
            try:
                resp = self.client.models.generate_content(model=self.model, contents=contents, config=config)
                break
            except self.errors.APIError as e:
                code, msg = getattr(e, "code", None), str(e)
                if code == 429:
                    if re.search(r"per\s*day|PerDay|daily", msg, re.I):
                        raise BudgetExceeded("Gemini 무료 일일 한도 소진") from e
                    if attempt >= 3:
                        raise BudgetExceeded("Gemini 분당 한도가 계속 초과됨") from e
                    m = re.search(r"retry in ([\d.]+)s|retryDelay\W+(\d+)", msg)
                    wait = min(float(m.group(1) or m.group(2)), 90) if m else 30.0
                    log.warning("  Gemini 분당 한도(429) → %.0f초 대기 후 재시도", wait)
                    time.sleep(wait + 1)
                    continue
                if code and code >= 500 and attempt < 4:
                    time.sleep(5 * attempt)
                    continue
                raise
        if resp is None:
            raise RuntimeError("Gemini 응답을 받지 못함")

        text = (resp.text or "").strip()
        um = resp.usage_metadata
        self._record_usage(getattr(um, "prompt_token_count", 0) or 0,
                           getattr(um, "candidates_token_count", 0) or 0, 0.0)
        if not text:
            raise ValueError("빈 응답 (안전 필터 또는 토큰 초과)")
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            m = re.search(r"\{.*\}", text, re.S)
            if not m:
                raise
            data = json.loads(m.group(0))
        return data, 0.0


def make_analyzer(profile: dict, usage: dict, no_ai: bool):
    """AI_PROVIDER=gemini|claude|none. 지정이 없으면 설정된 키를 보고 고른다(Gemini 우선)."""
    if no_ai:
        return None
    gkey = os.environ.get("GEMINI_API_KEY", "").strip()
    ckey = os.environ.get("ANTHROPIC_API_KEY", "").strip()
    provider = os.environ.get("AI_PROVIDER", "").strip().lower() or ("gemini" if gkey else "claude" if ckey else "none")
    if provider == "gemini" and gkey:
        model = os.environ.get("GEMINI_MODEL", "").strip() or DEFAULT_GEMINI_MODEL
        log.info("AI 엔진: Gemini %s (무료 티어 한도 안에서 사용, 호출 간격 %ss)", model,
                 os.environ.get("GEMINI_MIN_INTERVAL_SEC", "7"))
        return GeminiAnalyzer(gkey, model, profile, usage)
    if provider == "claude" and ckey:
        model = os.environ.get("CLAUDE_MODEL", "").strip() or DEFAULT_MODEL
        budget = float(os.environ.get("MONTHLY_BUDGET_USD", "3"))
        log.info("AI 엔진: Claude %s (월 예산 $%.2f, 이번 달 사용 $%.4f)", model, budget,
                 usage.get(now_kst().strftime("%Y-%m"), {}).get("cost_usd", 0))
        return ClaudeAnalyzer(ckey, model, profile, usage, budget)
    log.info("AI 엔진: 규칙 기반 (API 키 없음 또는 AI_PROVIDER=none)")
    return None


# ──────────────────────────────────────────────────────────────
# 규칙 기반 분석 (API 키 없을 때 / --no-ai)
# ──────────────────────────────────────────────────────────────
def rule_analyze(job: dict, text: str, profile: dict) -> dict:
    full = f"{job.get('title', '')}\n{text}"
    title = job.get("title", "")
    kws = profile.get("desired_job_keywords", [])
    title_hits = [k for k in kws if k.lower() in title.lower()]
    body_hits = [k for k in kws if k.lower() in full.lower()]
    comp_words = ["PW", "WFI", "정제수", "공기압축기", "컴프레셔", "냉동기", "항온항습", "공조기", "PSA", "질소",
                  "보일러", "예지보전", "예방보전", "진동", "에너지", "위험물", "PTW", "안전작업허가", "FAT", "GMP"]
    comp_hits = [w for w in comp_words if w.lower() in full.lower()]
    score = min(35, len(title_hits) * 20 + len(body_hits) * 5) + min(30, len(comp_hits) * 6)
    region = region_of(job.get("location", ""), profile.get("preferred_locations", []))
    score += 15 if region not in ("기타", "미상") else (5 if region == "미상" else 0)
    score += 10
    flags = []
    if re.search(r"경력\s*(?:[7-9]|1\d)\s*년\s*이상", full):
        flags.append("OVER_EXPERIENCE")
    if re.search(r"(대기|수질|폐기물)[^\n]{0,15}기사[^\n]{0,25}필수", full):
        flags.append("ENV_ENGINEER_REQUIRED")
    if re.search(r"(차량|자동차)\s*(A/?S|정비)", title):
        flags.append("VEHICLE_SERVICE")
    shift = detect_shift(full)
    score += 10 if shift == "상근" else 5
    lines = [l for l in (text or "").splitlines() if 8 <= len(l) <= 80 and not l.startswith("[")][:3]
    return {
        "company": job.get("company", ""), "title": title, "location": job.get("location", ""),
        "deadline": "", "deadline_text": job.get("deadline_text", ""), "employment_type": "",
        "experience_required": "", "work_schedule": shift, "score": score,
        "summary": lines or ["(규칙 기반) 본문 요약 없음"],
        "strengths": [f"키워드 일치: {', '.join(body_hits + comp_hits)[:80]}"] if (body_hits or comp_hits) else [],
        "warnings": ["AI 미사용: 키워드 규칙으로 계산한 참고 점수입니다"],
        "exclusion_flags": flags, "confidence": "low", "_cost": 0.0,
    }


# ──────────────────────────────────────────────────────────────
# 저장 데이터 처리
# ──────────────────────────────────────────────────────────────
def make_job(target: dict, L: dict, now: datetime) -> dict:
    d, _ = parse_deadline(L.get("deadline_text"), now.date())
    return {
        "id": L["id"],
        "url": L["url"],
        "source": target.get("source", ""),
        "target": target.get("name", ""),
        "company": L.get("company", ""),
        "title": L.get("title", ""),
        "location": L.get("location", ""),
        "region": "미상",
        "deadline": d.isoformat() if d else None,
        "deadline_text": L.get("deadline_text", ""),
        "employment_type": "",
        "experience": "",
        "work_schedule": "미상",
        "score": None,
        "summary": [],
        "strengths": [],
        "warnings": [],
        "flags": [],
        "confidence": "",
        "status": "open",
        "analysis": {"status": "pending", "engine": "", "attempts": 0, "analyzed_at": None, "cost_usd": 0.0},
        "first_seen": now.isoformat(),
        "last_seen": now.isoformat(),
        "alt_urls": [],
        "crawl": {
            "render": target.get("render", "requests"),
            "detail_urls": L.get("detail_urls", []),
            "detail_selectors": L.get("detail_selectors"),
            "extra_text": L.get("extra_text", ""),
        },
    }


def gather_detail(fetcher: Fetcher, job: dict) -> tuple[str, list[dict]]:
    c = job.get("crawl", {})
    body_parts, img_urls = [], []
    for u in c.get("detail_urls", []):
        html = fetcher.get(u, c.get("render", "requests"), referer=job["url"])
        if not html:
            continue
        body_parts.append(html_to_text(html, c.get("detail_selectors")))
        img_urls += [x for x in html_images(html, u, c.get("detail_selectors")) if x not in img_urls]
    body = "\n\n".join(p for p in body_parts if p)
    text = (f"[목록 정보] {c['extra_text']}\n\n" if c.get("extra_text") else "") + body
    text = text[:MAX_TEXT_CHARS]

    images: list[dict] = []
    if len(body) < MIN_TEXT_FOR_NO_IMAGES and img_urls:
        for u in img_urls[:MAX_IMAGES]:
            got = fetcher.get_bytes(u, referer=job["url"])
            if got:
                images += prepare_image_blocks(*got)
            if len(images) >= MAX_IMAGE_SEGMENTS:
                break
        images = images[:MAX_IMAGE_SEGMENTS]
    return text, images


def apply_result(job: dict, r: dict, profile: dict, engine: str, text: str):
    ref = today_kst()
    for key in ("company", "title", "location"):
        if not job.get(key) and clean(r.get(key)):
            job[key] = clean(r.get(key))
    if not job.get("deadline_text") and r.get("deadline_text"):
        job["deadline_text"] = clean(r.get("deadline_text"))

    d, kind = parse_deadline(job.get("deadline_text"), ref)
    if kind == "unknown" and r.get("deadline"):   # 목록에 마감 정보가 없을 때만 AI 값 사용
        d, kind2 = parse_deadline(r["deadline"], ref)
        kind = kind2 if d else kind
    job["deadline"] = d.isoformat() if d else None
    if kind == "rolling" and not job.get("deadline_text"):
        job["deadline_text"] = "상시채용"

    job["employment_type"] = clean(r.get("employment_type"))
    job["experience"] = clean(r.get("experience_required"))
    rule_shift = detect_shift(text)
    ai_shift = r.get("work_schedule") or "미상"
    job["work_schedule"] = "교대" if "교대" in (rule_shift, ai_shift) else (ai_shift if ai_shift != "미상" else rule_shift)
    job["region"] = region_of(job.get("location", ""), profile.get("preferred_locations", []))

    known = {e["id"] for e in profile.get("exclusions", [])}
    flags = [f for f in (r.get("exclusion_flags") or []) if isinstance(f, str) and (not known or f in known)]
    if job["deadline"] and date.fromisoformat(job["deadline"]) < ref and "CLOSED" not in flags:
        flags.append("CLOSED")
    score = max(0, min(100, int(r.get("score") or 0)))
    if job["work_schedule"] == "교대":
        score -= int(profile.get("shift_penalty", 0))
    caps = {e["id"]: e.get("max_score", 100) for e in profile.get("exclusions", [])}
    for f in flags:
        score = min(score, caps.get(f, 100))
    job["score"] = max(0, score)
    job["flags"] = flags
    job["summary"] = [clean(s) for s in (r.get("summary") or []) if clean(s)][:3]
    job["strengths"] = [clean(s) for s in (r.get("strengths") or []) if clean(s)][:4]
    job["warnings"] = [clean(s) for s in (r.get("warnings") or []) if clean(s)][:4]
    job["confidence"] = r.get("confidence", "")
    a = job["analysis"]
    a.update({"status": "done", "engine": engine, "analyzed_at": now_kst().isoformat(),
              "cost_usd": round(a.get("cost_usd", 0) + float(r.get("_cost", 0)), 5)})
    a.pop("error", None)


def refresh_status(job: dict, ref: date):
    if job.get("deadline") and date.fromisoformat(job["deadline"]) < ref:
        job["status"] = "closed"
        if "CLOSED" not in job.get("flags", []):
            job.setdefault("flags", []).append("CLOSED")
    elif "CLOSED" in job.get("flags", []):
        job["status"] = "closed"
    else:
        job["status"] = "open"


def merge_duplicate(jobs: dict, job: dict) -> bool:
    """다른 사이트에 올라온 같은 공고(기업명+공고명 동일)면 기존 공고에 링크만 합침."""
    fp = norm_key(job.get("company")) + "|" + norm_key(job.get("title"))
    if fp == "|" or not norm_key(job.get("company")):
        return False
    for other in jobs.values():
        if other["id"] == job["id"] or other.get("status") != "open":
            continue
        if norm_key(other.get("company")) + "|" + norm_key(other.get("title")) == fp:
            if job["url"] not in other["alt_urls"] and job["url"] != other["url"]:
                other["alt_urls"].append(job["url"])
            return True
    return False


# ──────────────────────────────────────────────────────────────
# 메인
# ──────────────────────────────────────────────────────────────
def main() -> int:
    ap = argparse.ArgumentParser(description="채용공고 수집 + AI(Gemini/Claude) 매칭")
    ap.add_argument("--no-ai", action="store_true", help="AI 없이 규칙 기반 점수")
    ap.add_argument("--target", help="이름에 이 문자열이 포함된 대상만 실행")
    ap.add_argument("--reanalyze", action="store_true", help="진행 중 공고 전체 재분석")
    ap.add_argument("--dry-run", action="store_true", help="저장하지 않음")
    ap.add_argument("--max-analyze", type=int, default=int(os.environ.get("MAX_ANALYZE_PER_RUN", "40")))
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    now, ref = now_kst(), today_kst()

    profile = load_profile()
    tcfg = load_json(TARGETS_FILE, {"targets": []})
    defaults = tcfg.get("defaults", {})
    db = load_json(DATA_FILE, None) or {"meta": {}, "jobs": []}
    meta = db.setdefault("meta", {})
    if any(j.get("sample") for j in db.get("jobs", [])):
        meta.clear()                      # 샘플 메타(가짜 사용량 등)도 함께 초기화
    usage = meta.setdefault("usage", {})

    # 샘플 데이터는 첫 실제 실행 때 제거
    jobs = {j["id"]: j for j in db.get("jobs", []) if not j.get("sample")}

    ai = make_analyzer(profile, usage, args.no_ai)
    model = ai.model if ai else "rule"

    fetcher = Fetcher(delay=float(defaults.get("request_delay_sec", 1.5)))
    target_report = []
    new_ids = []
    analyzed = errors = 0
    try:
        # 1) 목록 수집
        for t in tcfg.get("targets", []):
            if not t.get("enabled", True):
                continue
            if args.target and args.target not in t.get("name", ""):
                continue
            log.info("▶ %s", t["name"])
            rep = {"name": t["name"], "source": t.get("source", ""), "found": 0, "new": 0, "ok": True, "error": ""}
            target_report.append(rep)
            html = fetcher.get(t["url"], t.get("render", "requests"))
            if not html:
                rep.update(ok=False, error="페이지를 불러오지 못함")
                continue
            try:
                mode = t.get("mode", "links")
                if mode == "saramin":
                    listings = collect_saramin(html, t)
                elif mode == "ai_list":
                    listings = collect_ai_list(html, t, ai if ai and not ai.disabled else None)
                else:
                    listings = collect_links(html, t)
            except BudgetExceeded as e:
                log.warning("  %s", e)
                rep.update(ok=False, error=str(e))
                continue
            except Exception as e:
                log.exception("  파싱 오류")
                rep.update(ok=False, error=f"파싱 오류: {e}")
                continue

            must = t.get("location_must_include")
            if must:
                listings = [L for L in listings if not L.get("location") or any(m in L["location"] for m in must)]
            listings = listings[: int(t.get("max_items", defaults.get("max_items", 30)))]
            rep["found"] = len(listings)
            if not listings:
                rep.update(ok=False, error="공고를 찾지 못함 (선택자/URL 확인 필요)")
            for L in listings:
                if L["id"] in jobs:
                    jobs[L["id"]]["last_seen"] = now.isoformat()
                    continue
                jobs[L["id"]] = make_job(t, L, now)
                new_ids.append(L["id"])
                rep["new"] += 1
            log.info("  발견 %d건 / 신규 %d건", rep["found"], rep["new"])

        # 2) 분석 대상 선정: 신규 + 이전에 분석 못 한 것 (+ --reanalyze 시 진행 중 전체)
        for j in jobs.values():
            refresh_status(j, ref)
        queue = [j for j in jobs.values() if j["status"] == "open" and (
            args.reanalyze or (j["analysis"]["status"] in ("pending", "error")
                               and j["analysis"].get("attempts", 0) < MAX_ATTEMPTS))]
        queue.sort(key=lambda j: j["first_seen"], reverse=True)
        log.info("분석 대기 %d건 (이번 실행 최대 %d건)", len(queue), args.max_analyze)

        for j in queue[: args.max_analyze]:
            log.info("· 분석: [%s] %s", j.get("company") or j.get("source"), j.get("title"))
            text, images = gather_detail(fetcher, j)
            j["analysis"]["attempts"] = j["analysis"].get("attempts", 0) + 1
            try:
                if ai and not ai.disabled:
                    r = ai.analyze(j, text, images)
                    engine = model
                else:
                    r = rule_analyze(j, text, profile)
                    engine = "rule"
                apply_result(j, r, profile, engine, text)
                analyzed += 1
                if j["id"] in new_ids and merge_duplicate(jobs, j):
                    log.info("  → 다른 사이트의 같은 공고와 병합")
                    del jobs[j["id"]]
            except BudgetExceeded as e:
                log.warning("  %s → 남은 공고는 다음 실행으로", e)
                j["analysis"]["attempts"] -= 1
                ai.disabled = True
                break
            except Exception as e:
                errors += 1
                j["analysis"].update(status="error", error=str(e)[:300])
                log.warning("  분석 실패: %s", e)
                if ai and type(e).__name__ in ("AuthenticationError", "PermissionDeniedError"):
                    log.error("API 키 오류 → 이번 실행은 AI 분석 중단")
                    ai.disabled = True

        # 3) 상태 갱신 & 오래된 마감 공고 정리
        retention = int(os.environ.get("RETENTION_DAYS", "90"))
        for jid in list(jobs):
            j = jobs[jid]
            refresh_status(j, ref)
            if j["status"] == "closed":
                basis = j.get("deadline") or j.get("last_seen", "")[:10]
                if basis and date.fromisoformat(basis[:10]) < ref - timedelta(days=retention):
                    del jobs[jid]
    finally:
        fetcher.close()

    # 4) 저장
    out_jobs = sorted(jobs.values(), key=lambda j: (j["status"] != "open", -(j["score"] or -1), j["first_seen"]))
    month = usage.get(now.strftime("%Y-%m"), {})
    meta.update({
        "updated_at": now.isoformat(),
        "model": model,
        "provider": ai.provider if ai else "rule",
        "total": len(out_jobs),
        "open": sum(1 for j in out_jobs if j["status"] == "open"),
        "last_run": {
            "at": now.isoformat(), "new": len(new_ids), "analyzed": analyzed, "errors": errors,
            "pending": sum(1 for j in out_jobs if j["analysis"]["status"] != "done" and j["status"] == "open"),
            "run_cost_usd": round(ai.run_cost, 5) if ai else 0.0,
            "run_calls": ai.run_calls if ai else 0,
            "month_cost_usd": month.get("cost_usd", 0.0),
            "month_calls": month.get("calls", 0),
            "targets": target_report,
        },
    })
    # 월별 사용량은 최근 6개월만 보관
    for k in sorted(usage)[:-6]:
        usage.pop(k, None)
    db["jobs"] = out_jobs

    log.info("완료: 신규 %d / 분석 %d / 오류 %d / AI 호출 %d회 / 비용 $%.4f",
             len(new_ids), analyzed, errors, meta["last_run"]["run_calls"], meta["last_run"]["run_cost_usd"])
    write_step_summary(meta)

    if args.dry_run:
        log.info("(dry-run) 저장하지 않음")
        return 0
    DATA_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = DATA_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(db, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(DATA_FILE)
    return 0


def write_step_summary(meta: dict):
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    lr = meta["last_run"]
    lines = [
        f"### 채용공고 수집 결과 ({meta['updated_at'][:16].replace('T', ' ')} KST)",
        f"- 신규 {lr['new']}건 · 분석 {lr['analyzed']}건 · 오류 {lr['errors']}건 · 분석 대기 {lr['pending']}건",
        (f"- AI 호출: 이번 실행 {lr.get('run_calls', 0)}회 / 이번 달 {lr.get('month_calls', 0)}회 (Gemini 무료 티어)"
         if meta.get("provider") == "gemini" else
         f"- 비용: 이번 실행 ${lr['run_cost_usd']:.4f} / 이번 달 ${lr['month_cost_usd']:.4f}"),
        "", "| 대상 | 발견 | 신규 | 상태 |", "|---|---:|---:|---|",
    ]
    for t in lr["targets"]:
        lines.append(f"| {t['name']} | {t['found']} | {t['new']} | {'✅' if t['ok'] else '⚠️ ' + t['error']} |")
    with open(path, "a", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


if __name__ == "__main__":
    sys.exit(main())
