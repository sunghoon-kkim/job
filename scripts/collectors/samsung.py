"""모듈 4: 삼성채용 (samsungcareers.com) — 전 계열사 공고

  목록: POST /hr/list.data  (HTML 조각, 페이지당 공고 카드)
  상세: GET  /recruit/detail.data?seqno=…  (JSON: 공통 자격 + 직무별 업무/자격/우대/참고)
브라우저 없이 동작하므로 Apps Script(gas)로도 수집할 수 있다. Collectors.gs와 같은 로직.
"""
from __future__ import annotations

import json
import re
from urllib.parse import parse_qs, urlsplit

from .base import Collector, Fetcher, clean, html_to_text, soup

ORIGIN = "https://www.samsungcareers.com"
LIST_PARAMS = ["strVal", "strTxt", "strKey", "strCompany", "strType", "strOrderBy"]
HEADERS = {"Referer": f"{ORIGIN}/hr/"}


class SamsungCollector(Collector):
    name = "samsung"
    label = "삼성채용"
    hosts = ("samsungcareers.com",)
    keyword_filter = True

    def list(self, fx: Fetcher, target: dict, browser: bool) -> list[dict]:
        q = parse_qs(urlsplit(target["url"]).query)   # ?strCompany=… 같은 검색 조건은 그대로 전달
        out, seen = [], set()
        for page in range(1, 11):
            data = {"currentPageNo": str(page), "intNo": "0", "strEntity": ""}
            data.update({k: (q.get(k) or [""])[0] for k in LIST_PARAMS})
            html = fx.post(f"{ORIGIN}/hr/list.data", data, headers=HEADERS)
            if not html:
                break
            items = [it for it in parse_list(html) if it["seq"] not in seen]
            seen.update(it["seq"] for it in items)
            out.extend(items)
            m = re.search(r'data-max="(\d+)"', html)
            if not items or page >= int(m.group(1) if m else 1):
                break
        return out

    def detail(self, fx: Fetcher, item: dict, browser: bool) -> str:
        raw = fx.get(f"{ORIGIN}/recruit/detail.data?seqno={item['seq']}&strCode=", referer=f"{ORIGIN}/hr/")
        try:
            data = json.loads(raw or "")
        except ValueError:
            return ""
        return detail_text(data["data"]) if data.get("success") else ""


def parse_list(html: str) -> list[dict]:
    out = []
    for li in soup(html).select("li"):
        a = li.select_one("a[data-value]")
        if not a:
            continue
        seq = a["data-value"].replace(",", "")
        title = clean(a.select_one(".title").get_text(" ")) if a.select_one(".title") else ""
        company = clean(a.select_one(".company").get_text(" ")) if a.select_one(".company") else ""
        period_el = a.select_one(".period")
        period = clean(period_el.get_text(" ")) if period_el else ""
        career_el = a.select_one(".info span")
        career = clean(career_el.get_text(" ")) if career_el else ""
        tasks = [clean(x.get_text(" ")) for x in li.select(".flag.grey")]
        out.append({
            "seq": seq,
            "url": f"{ORIGIN}/hr/?no={seq}",
            "title": title,
            "company": company,
            "deadline": (period.split("~")[1].strip() if "~" in period else ""),
            "extra": " / ".join(x for x in [career, period, ", ".join(tasks)] if x),
            "match_text": " ".join([title] + tasks),
        })
    return out


def _t(s) -> str:
    return html_to_text(str(s or "").replace("\n", "<br>"))


def _dt(s) -> str:
    s = str(s or "")
    return f"{s[:4]}-{s[4:6]}-{s[6:8]} {s[8:10]}:{s[10:12]}" if len(s) >= 12 else s


def detail_text(data: dict) -> str:
    r = data.get("result") or {}
    parts = [
        f"기업: {r.get('cmpNameKr') or ''}",
        f"공고: {r.get('title') or ''}",
        f"접수기간: {_dt(r.get('startdate'))} ~ {_dt(r.get('enddate'))}",
        f"[공통 지원자격]\n{_t(r.get('qlfctKr'))}" if r.get("qlfctKr") else "",
    ]
    for i, it in enumerate(data.get("items") or [], 1):
        parts.append("\n".join(x for x in [
            f"[모집직무 {i}] {it.get('titleKr') or ''}",
            f"· 담당업무\n{_t(it.get('taskKr'))}" if it.get("taskKr") else "",
            f"· 지원자격\n{_t(it.get('qlfctKr'))}" if it.get("qlfctKr") else "",
            f"· 우대사항\n{_t(it.get('favorKr'))}" if it.get("favorKr") else "",
            f"· 설명\n{_t(it.get('explnKr'))}" if it.get("explnKr") else "",
            f"· 참고사항\n{_t(it.get('memoKr'))}" if it.get("memoKr") else "",
        ] if x))
    if r.get("stepKr"):
        parts.append(f"[전형절차]\n{_t(r['stepKr'])}")
    if r.get("etcKr"):
        parts.append(f"[기타]\n{_t(r['etcKr'])}")
    return "\n\n".join(p for p in parts if p)
