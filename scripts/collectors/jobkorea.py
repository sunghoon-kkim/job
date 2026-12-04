"""모듈 2: 잡코리아 — 검색 결과 URL을 Config에 넣으면 그 결과 목록을 수집"""
from __future__ import annotations

import re
from urllib.parse import urljoin

from .base import Collector, Fetcher, clean, soup


class JobkoreaCollector(Collector):
    name = "jobkorea"
    label = "잡코리아"
    hosts = ("jobkorea.co.kr",)
    keyword_filter = False

    def list(self, fx: Fetcher, target: dict, browser: bool) -> list[dict]:
        html = fx.get(target["url"], browser=browser)
        return parse_list(html, target["url"]) if html else []

    def company_info(self, fx: Fetcher, item: dict) -> dict | None:
        html = fx.get(item["url"])
        return parse_company(html) if html else None


# 공고 페이지에 심어진 기업 데이터 (따옴표가 \" 로 들어 있다)
EMPLOYEES_RX = re.compile(r'\\?"employeeCount\\?":\s*(\d+)(?:,\\?"companyTypeName\\?":\\?"([^"\\]*))?')


def parse_company(html: str) -> dict | None:
    m = EMPLOYEES_RX.search(html)
    if not m or not int(m.group(1)):
        return None
    return {"employees": int(m.group(1)), "type": m.group(2) or ""}


REGION_RX = re.compile(r"(서울|경기|인천|부산|대구|광주|대전|울산|세종|강원|충북|충남|전북|전남|경북|경남|제주|전남광주)\S*\s+\S+?[시군구](?=\s|$)")


def parse_list(html: str, base: str) -> list[dict]:
    """카드(CardJob) 단위로 제목 · 기업명 · 근무지를 읽는다. 카드를 못 찾으면 링크 기준으로 수집."""
    out = parse_cards(html)
    return out if out else parse_links(html, base)


def parse_cards(html: str) -> list[dict]:
    out, seen = [], set()
    for card in soup(html).select('[data-sentry-component="CardJob"]'):
        link = card.find("a", href=re.compile(r"/Recruit/GI_Read/\d+"))
        if not link:
            continue
        jid = re.search(r"/Recruit/GI_Read/(\d+)", link["href"]).group(1)
        if jid in seen:
            continue
        seen.add(jid)
        t_el = card.select_one('[data-sentry-component="Title"]')
        title = clean(t_el.get_text(" ")) if t_el else ""
        if not title:
            continue
        texts = [clean(x) for x in card.stripped_strings]
        ti = texts.index(title) if title in texts else -1
        logo = card.find("img", alt=re.compile(r"로고$"))
        company = re.sub(r"\s*로고$", "", logo["alt"]).strip() if logo else ""
        if not company and ti >= 0 and ti + 1 < len(texts):
            company = texts[ti + 1]
        if company == "희망기업":   # 기업명 비공개
            company = ""
        loc = next((m.group(0) for t in texts if (m := REGION_RX.search(t))), "")
        url = f"https://www.jobkorea.co.kr/Recruit/GI_Read/{jid}"
        out.append({
            "url": url,
            "title": title[:150],
            "company": company,
            "location": loc,
            "extra": " / ".join(texts[ti + 1:ti + 6]) if ti >= 0 else "",
            "detail_urls": [url, f"https://www.jobkorea.co.kr/Recruit/GI_Read_Comt_Ifrm?Gno={jid}"],
        })
    return out


def parse_links(html: str, base: str) -> list[dict]:
    groups: dict[str, dict] = {}
    for a in soup(html).find_all("a", href=True):
        m = re.search(r"/Recruit/GI_Read/(\d+)", urljoin(base, a["href"]))
        if not m:
            continue
        g = groups.setdefault(m.group(1), {"texts": [], "ctx": ""})
        t = clean(a.get_text(" "))
        if t:
            g["texts"].append(t)
        if not g["ctx"]:
            node = a.parent
            for _ in range(5):
                if node is None:
                    break
                ctx = clean(node.get_text(" "))
                if len(ctx) > len(t) + 15:
                    g["ctx"] = ctx[:400]
                    break
                node = node.parent
    out = []
    for jid, g in groups.items():
        texts = [t for t in g["texts"] if len(t) >= 4]
        if not texts:
            continue
        url = f"https://www.jobkorea.co.kr/Recruit/GI_Read/{jid}"
        out.append({
            "url": url,
            "title": max(texts, key=len)[:150],
            "extra": g["ctx"],
            "detail_urls": [url, f"https://www.jobkorea.co.kr/Recruit/GI_Read_Comt_Ifrm?Gno={jid}"],
        })
    return out
