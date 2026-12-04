"""수집 모듈 공통 부품: 네트워크(Fetcher), HTML→텍스트, URL 정규화, 모듈 기본 클래스"""
from __future__ import annotations

import logging
import re
import time
from urllib.parse import urljoin, urlsplit

import requests
from bs4 import BeautifulSoup

log = logging.getLogger("collector")

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
TRACKING_RX = re.compile(r"([?&])(utm_[^=&]+|fbclid|gclid|t_ref|t_ref_content|t_ref_area|search_uuid)=[^&#]*", re.I)


def clean(s: str | None) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def norm_url(u: str) -> str:
    """Code.gs의 normUrl_과 같은 규칙(중복 판정 기준): 추적 파라미터·끝 슬래시 제거"""
    s = (u or "").strip()
    if not s:
        return ""
    s = TRACKING_RX.sub(r"\1", s)
    s = re.sub(r"&&+", "&", s)
    s = re.sub(r"[?&]+(#|$)", r"\1", s, count=1)
    s = re.sub(r"\?&+", "?", s, count=1)
    return s.rstrip("/")


def soup(html: str) -> BeautifulSoup:
    return BeautifulSoup(html, "lxml")


def html_to_text(html: str, selectors: list[str] | None = None) -> str:
    doc = soup(html)
    for t in doc(["script", "style", "noscript", "svg", "iframe", "form", "button"]):
        t.decompose()
    nodes = []
    for sel in selectors or []:
        nodes.extend(doc.select(sel))
    if not nodes:
        for t in doc(["header", "footer", "nav"]):
            t.decompose()
        nodes = [doc.body or doc]
    out = []
    for n in nodes:
        for line in n.get_text("\n").splitlines():
            line = clean(line)
            if line:
                out.append(line)
    return "\n".join(out)


IMAGE_SKIP_RX = re.compile(r"logo|icon|btn|button|banner|blank|spacer|sns|share|watermark|bullet|arrow|footer|header|common|\.gif(\?|$)|\.svg(\?|$)", re.I)


def html_images(html: str, base: str, selectors: list[str] | None = None) -> list[str]:
    """본문 영역의 이미지 URL (로고·아이콘·작은 이미지 제외). Collectors.gs의 imageUrls_와 같은 규칙"""
    doc = soup(html)
    roots = [n for sel in selectors or [] for n in doc.select(sel)] or [doc]
    out: list[str] = []
    for r in roots:
        for img in r.find_all("img"):
            src = img.get("data-src") or img.get("data-original") or img.get("src") or ""
            if not src or src.startswith("data:") or IMAGE_SKIP_RX.search(src):
                continue
            w = str(img.get("width") or "")
            if w.isdigit() and int(w) < 200:
                continue
            u = urljoin(base, src)
            if u.startswith("http") and u not in out:
                out.append(u)
    return out[:8]


class Fetcher:
    """requests 세션 + 필요할 때만 띄우는 Playwright 브라우저 (쿠키·세션 공유)"""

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

    # ── requests ──
    def get(self, url: str, browser: bool = False, referer: str | None = None) -> str | None:
        if browser:
            page = self.open_page(url)
            if page is None:
                return None
            try:
                return page.content()
            finally:
                page.close()
        self._wait()
        try:
            r = self.s.get(url, timeout=20, headers={"Referer": referer} if referer else None)
            r.raise_for_status()
            if not r.encoding or r.encoding.lower() == "iso-8859-1":
                r.encoding = r.apparent_encoding
            return r.text
        except requests.RequestException as e:
            log.warning("  요청 실패 %s (%s)", url, e)
            return None

    def post(self, url: str, data: dict, headers: dict | None = None) -> str | None:
        self._wait()
        try:
            r = self.s.post(url, data=data, timeout=20, headers=headers)
            r.raise_for_status()
            return r.text
        except requests.RequestException as e:
            log.warning("  요청 실패 %s (%s)", url, e)
            return None

    # ── Playwright ──
    def open_page(self, url: str):
        """브라우저로 페이지를 열어 렌더링이 끝난 Page를 돌려준다. 호출한 쪽이 page.close() 할 것."""
        self._wait()
        try:
            if self._browser is None:
                from playwright.sync_api import sync_playwright
                self._pw = sync_playwright().start()
                self._browser = self._pw.chromium.launch(headless=True)
                self._ctx = self._browser.new_context(user_agent=UA, locale="ko-KR",
                                                      viewport={"width": 1366, "height": 900})
            page = self._ctx.new_page()
            page.goto(url, wait_until="domcontentloaded", timeout=60000)
            try:
                page.wait_for_load_state("networkidle", timeout=20000)
            except Exception:
                pass
            page.wait_for_timeout(1500)
            return page
        except Exception as e:
            log.warning("  브라우저 렌더링 실패 %s (%s)", url, e)
            return None

    def close(self):
        try:
            if self._browser:
                self._browser.close()
            if self._pw:
                self._pw.stop()
        except Exception:
            pass


class Collector:
    """사이트 모듈 기본형. 새 사이트는 이 클래스를 상속해 list()/detail()을 구현한다.

    Item(dict) 필드
      url        중복 판정 기준 + 대시보드 원본 링크 (필수)
      title      공고명 (필수)
      company, location, deadline, work_type   알면 채움 (모르면 AI가 본문에서 채움)
      extra      목록에서 얻은 부가 정보 → 본문 앞에 붙어 AI에 전달
      match_text 키워드 필터에 쓸 텍스트 (없으면 title + extra)
    """
    name = ""
    label = ""
    hosts: tuple[str, ...] = ()
    keyword_filter = True          # True면 대상 키워드(없으면 전역 키워드)로 거른다
    requires_browser = False       # True면 수집 방식과 관계없이 브라우저 사용

    def matches(self, url: str) -> bool:
        host = urlsplit(url).netloc.lower()
        return any(h in host for h in self.hosts)

    def list(self, fx: Fetcher, target: dict, browser: bool) -> list[dict]:
        raise NotImplementedError

    def company_info(self, fx: Fetcher, item: dict) -> dict | None:
        """기업 규모 {'employees': 사원수, 'type': 기업구분}. 확인할 수 없는 사이트는 None"""
        return None

    def detail(self, fx: Fetcher, item: dict, browser: bool) -> str:
        """기본: item['detail_urls'](없으면 url)를 받아 텍스트로. 이미지 URL은 item['images']에 모은다
        (본문이 통째로 이미지인 공고는 Apps Script가 이 이미지를 Gemini에 함께 보낸다)"""
        parts = []
        images = item.setdefault("images", [])
        for u in item.get("detail_urls") or [item["url"]]:
            html = fx.get(u, browser=browser, referer=item["url"])
            if html:
                parts.append(html_to_text(html, item.get("detail_selectors")))
                images.extend(x for x in html_images(html, u, item.get("detail_selectors")) if x not in images)
        return "\n\n".join(p for p in parts if p)
