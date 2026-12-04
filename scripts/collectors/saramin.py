"""모듈 1: 사람인 — 검색 결과 URL을 Config에 넣으면 그 결과 목록을 수집"""
from __future__ import annotations

import re
from urllib.parse import urljoin

from .base import Collector, Fetcher, clean, soup

# 본문은 view-detail(iframe 원본)의 .user_content에 있다. view 페이지는 JS 껍데기라 쓰지 않는다.
DETAIL_SELECTORS = [".user_content"]
# 기업정보 페이지의 "963 명 출처: 국민연금 사원수"
EMPLOYEES_RX = re.compile(r"([\d,]+)\s*명\s*(?:출처\s*:\s*국민연금\s*)?사원수")


class SaraminCollector(Collector):
    name = "saramin"
    label = "사람인"
    hosts = ("saramin.co.kr",)
    keyword_filter = False  # 검색 URL 자체가 필터

    def list(self, fx: Fetcher, target: dict, browser: bool) -> list[dict]:
        html = fx.get(target["url"], browser=browser)
        return parse_list(html) if html else []

    def company_info(self, fx: Fetcher, item: dict) -> dict | None:
        if not item.get("company_url"):
            return None
        html = fx.get(item["company_url"], referer=item["url"])
        return parse_company(html) if html else None


def parse_company(html: str) -> dict | None:
    m = EMPLOYEES_RX.search(clean(soup(html).get_text(" ")))
    n = int(m.group(1).replace(",", "") or 0) if m else 0
    return {"employees": n, "type": ""} if n else None


def parse_list(html: str) -> list[dict]:
    out = []
    for item in soup(html).select("div.item_recruit"):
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
            "url": f"https://www.saramin.co.kr/zf_user/jobs/relay/view?rec_idx={rec}",
            "title": clean(a.get("title") or a.get_text(" ")),
            "company": clean(corp.get_text(" ")) if corp else "",
            "company_url": urljoin("https://www.saramin.co.kr", corp["href"]) if corp and "company-info" in corp.get("href", "") else "",
            "location": conds[0] if conds else "",
            "deadline": clean(date_el.get_text(" ")) if date_el else "",
            "extra": " / ".join(conds + ([clean(sector.get_text(" "))] if sector else [])),
            "detail_urls": [f"https://www.saramin.co.kr/zf_user/jobs/relay/view-detail?rec_idx={rec}"],
            "detail_selectors": DETAIL_SELECTORS,
        })
    return out
