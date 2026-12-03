"""모듈 5: 일반 사이트 — 전용 모듈이 없는 채용관. 링크 텍스트를 공고로 보고 키워드로 거른다.

href 없이 JS로 상세를 여는 항목은 '목록 URL#job-해시'를 고유 URL로 쓰고 목록 문맥만 본문으로 보낸다.
"""
from __future__ import annotations

import hashlib
import re
from urllib.parse import urljoin

from .base import Collector, Fetcher, clean, norm_url, soup


class GenericCollector(Collector):
    name = "generic"
    label = "일반 (키워드 링크)"
    hosts = ()
    keyword_filter = True

    def matches(self, url: str) -> bool:
        return False

    def list(self, fx: Fetcher, target: dict, browser: bool) -> list[dict]:
        html = fx.get(target["url"], browser=browser)
        return parse_list(html, target["url"]) if html else []


def parse_list(html: str, base: str) -> list[dict]:
    seen, out = set(), []
    for a in soup(html).find_all("a"):
        text = clean(a.get_text(" "))
        if not (4 <= len(text) <= 150):
            continue
        href = (a.get("href") or "").strip()
        ctx = clean(a.parent.get_text(" "))[:600] if a.parent else text
        if href and not re.match(r"^(javascript:|#|mailto:)", href, re.I):
            url = norm_url(urljoin(base, href))
            detail = [url]
        else:
            url = f"{norm_url(base)}#job-{hashlib.sha1(text.encode()).hexdigest()[:10]}"
            detail = []
        if url in seen or url == norm_url(base):
            continue
        seen.add(url)
        item = {"url": url, "title": text, "extra": ctx}
        if detail:
            item["detail_urls"] = detail
        else:
            item["no_detail"] = True
        out.append(item)
    return out
