"""모듈 3: 현대자동차 · 기아 채용 포털

두 사이트는 같은 플랫폼(HKMC)을 쓴다.
  - 목록 페이지는 NetFunnel 대기열을 거친 뒤 JS로 그려지고, 공고 목록은 JSON API로 받아 온다.
  - API는 브라우저 세션 쿠키와 x-hkmc-* 헤더가 있어야 응답하므로
    Playwright로 목록 페이지를 연 다음 '그 페이지 안에서' fetch로 API를 호출한다.
  - 상세는 applyView 페이지를 렌더링해 본문을 읽는다.
HTML 구조 대신 API 응답(JSON)을 쓰므로 화면 디자인이 바뀌어도 잘 깨지지 않는다.
"""
from __future__ import annotations

import json
from urllib.parse import urlsplit

from .base import Collector, Fetcher, clean, html_to_text, log

SITES = {
    "talent.hyundai.com": {"svc": "HM", "hgr": "1", "ext": "hc", "company": "현대자동차"},
    "career.kia.com": {"svc": "KM", "hgr": "2", "ext": "kc", "company": "기아"},
}

FETCH_JS = """async ([url, svc]) => {
  const r = await fetch(url, { headers: {
    'x-hkmc-service': svc, 'x-hkmc-token': 'null', 'x-hkmc-emp-token': 'null',
    'Accept': 'application/json, text/plain, */*' } });
  return [r.status, await r.text()];
}"""


def _date(s: str | None) -> str:
    s = s or ""
    return f"{s[:4]}-{s[4:6]}-{s[6:8]}" if len(s) >= 8 and s[:8].isdigit() else ""


class HyundaiKiaCollector(Collector):
    name = "hyundai_kia"
    label = "현대차·기아"
    hosts = tuple(SITES)
    keyword_filter = True       # 전 직군이 섞여 있으므로 직무 키워드로 거른다
    requires_browser = True

    def list(self, fx: Fetcher, target: dict, browser: bool) -> list[dict]:
        host = urlsplit(target["url"]).netloc.lower()
        site = SITES.get(host)
        if not site:
            log.warning("  지원하지 않는 호스트: %s", host)
            return []
        origin = f"https://{host}"
        page = fx.open_page(f"{origin}/apply/applyList.{site['ext']}")  # NetFunnel 통과 + 세션 쿠키
        if page is None:
            return []
        try:
            api = (f"{origin}/api/rec/AP-{site['svc']}-FO-02700?hgrCd={site['hgr']}&lang=ko"
                   f"&page=1&pageblock=300&searchText=")
            status, text = page.evaluate(FETCH_JS, [api, site["svc"]])
        finally:
            page.close()
        try:
            rows = json.loads(text)["data"]["list"]
        except (ValueError, KeyError, TypeError):
            log.warning("  목록 API 응답을 읽지 못함 (HTTP %s): %s", status, text[:120])
            return []

        out = []
        for j in rows:
            title = clean(j.get("recuNoticeNm"))
            if not title:
                continue
            url = (f"{origin}/apply/applyView.{site['ext']}?recuYy={j.get('recuYy')}"
                   f"&recuType={j.get('recuType')}&recuCls={j.get('recuCls')}")
            start, end = _date(j.get("applyStartDt")), _date(j.get("applyEndDt"))
            fields = [clean(j.get(k)) for k in ("secCodeNm", "fldCodeNm", "channelCodeNm")]
            out.append({
                "url": url,
                "title": title,
                "company": site["company"],
                "location": clean(j.get("workPlaceCodeNm")),
                "deadline": end,
                "extra": " / ".join([f for f in fields if f and f != "기타"]
                                    + [f"근무지 {clean(j.get('workPlaceCodeNm'))}", f"접수 {start} ~ {end}"]),
                # 부문(secCodeNm)은 '생산/제조'처럼 넓어서 구매·SW 공고까지 걸리므로 제목 + 직무만 본다
                "match_text": f"{title} {clean(j.get('fldCodeNm'))}",
            })
        return out

    def detail(self, fx: Fetcher, item: dict, browser: bool) -> str:
        html = fx.get(item["url"], browser=True)
        if not html:
            return ""
        text = html_to_text(html)
        i = text.find(item["title"])       # 상단 메뉴 등 사이트 공통 영역 제거
        return text[i:] if i > 0 else text
