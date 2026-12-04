#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
채용공고 하이브리드 수집기
==========================

Apps Script(UrlFetchApp)로 가져오기 어려운 사이트(봇 차단, JS 렌더링, 대기열·세션)를 대신 수집해
Code.gs 웹앱의 doPost(action=ingest)로 본문을 보냅니다. AI 분석은 Apps Script가 합니다.

  1) 웹앱 doGet(action=urls) → Config 시트의 수집 대상 + 이미 수집한 URL 목록
  2) 수집 방식이 python / browser 인 대상만, 사이트 모듈(scripts/collectors/)로 목록 수집
  3) 제목 사전 제외어 · 키워드 필터 → 이미 있는 URL 제외 → 새 공고만 상세 본문 수집
  4) doPost(action=ingest)로 전송 → Raw 대기열 → Apps Script가 Gemini 분석 → Jobs 시트

사용법
  export APPS_SCRIPT_URL="https://script.google.com/macros/s/…/exec"
  export APPS_SCRIPT_TOKEN="…"              # Apps Script 스크립트 속성 API_TOKEN과 같은 값
  python scripts/collector.py                # 전체 실행
  python scripts/collector.py --target 기아 --limit 5
  python scripts/collector.py --dry-run      # 전송하지 않고 결과만 출력
  python scripts/collector.py --include-gas  # 방식이 gas인 대상도 이쪽에서 수집

  # Apps Script 없이 모듈만 시험 (설정 대신 URL 직접 지정)
  python scripts/collector.py --try-url https://career.kia.com/apply/applyList.kc --limit 3
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
import time

import requests

from collectors import REGISTRY, Fetcher, norm_url, resolve

MAX_BODY_CHARS = 15000
BATCH_SIZE = 5  # 한 번에 보내는 공고 수 (작을수록 요청 하나가 빨리 끝남)
COMPANY_LOOKUP_LIMIT = 200  # 한 번 실행에서 직원수를 확인할 최대 기업 수
log = logging.getLogger("collector")


def split_list(s: str | None) -> list[str]:
    return [x.strip() for x in re.split(r"[,\n]", s or "") if x.strip()]


def passes_prefilter(item: dict, keywords: list[str], title_exclude: list[str]) -> bool:
    """Collectors.gs의 passesPrefilter_와 같은 규칙"""
    title = item.get("title", "")
    if any(w in title for w in title_exclude):
        return False
    if not keywords:
        return True
    text = (item.get("match_text") or f"{title} {item.get('extra', '')}").lower()
    return any(k.lower() in text for k in keywords)


# ─── Apps Script 통신 ────────────────────────────────────────────────────────
class GasClient:
    """Apps Script 웹앱 호출.

    Apps Script는 오래 쉬었다가 처음 깨어날 때(콜드 스타트)나 Google 쪽이 붐빌 때 응답이 1분 넘게 걸리기도 한다.
    그래서 응답 대기를 넉넉히(연결 20초 · 응답 180초) 잡고, 시간 초과·연결 오류·5xx는 간격을 늘려 가며 다시 시도한다.
    다시 보내도 안전하다: ingest는 서버가 URL로 중복을 걸러 내고, urls는 읽기 전용이다.
    """
    TIMEOUT = (20, 180)        # (연결, 응답 대기) 초
    RETRY_WAITS = (10, 30, 60)  # 재시도 전 대기 초 → 최대 4번 시도

    def __init__(self, url: str, token: str):
        self.url = url
        self.token = token
        self.s = requests.Session()

    def _call(self, what: str, method: str, retry: bool = True, **kw) -> dict:
        waits = self.RETRY_WAITS if retry else ()
        for attempt in range(len(waits) + 1):
            t0 = time.time()
            try:
                r = self.s.request(method, self.url, timeout=self.TIMEOUT, **kw)
                if r.status_code >= 500:
                    raise requests.HTTPError(f"HTTP {r.status_code}", response=r)
                data = self._unwrap(r)
                log.debug("  Apps Script %s %.1f초", what, time.time() - t0)
                return data
            except (requests.Timeout, requests.ConnectionError, requests.HTTPError) as e:
                took = time.time() - t0
                if attempt >= len(waits):
                    raise RuntimeError(f"Apps Script {what} 요청 실패 ({len(waits) + 1}번 시도): {e}") from e
                log.warning("  Apps Script %s 응답 지연·오류 (%.0f초, %s) → %d초 뒤 다시 시도 (%d/%d)",
                            what, took, type(e).__name__, waits[attempt], attempt + 1, len(waits))
                time.sleep(waits[attempt])
        return {}

    def _post(self, payload: dict) -> bytes:
        return json.dumps({**payload, "token": self.token}, ensure_ascii=False).encode("utf-8")

    def get_state(self) -> dict:
        return self._call("설정·URL 조회", "GET", params={"action": "urls", "token": self.token})

    def ingest(self, jobs: list[dict]) -> dict:
        return self._call("공고 전송", "POST", data=self._post({"action": "ingest", "source": "collector", "jobs": jobs}),
                          headers={"Content-Type": "text/plain;charset=utf-8"})

    def start(self) -> None:
        """수집 시작을 알린다 → 대시보드 진행 표시에 'GitHub 수집기 수집 중'이 뜬다 (실패해도 수집은 계속)"""
        try:
            self._call("시작 알림", "POST", retry=False, data=self._post({"action": "collectorStart",
                                                                "runId": os.environ.get("GITHUB_RUN_ID", "")}),
                       headers={"Content-Type": "text/plain;charset=utf-8"})
        except Exception as e:
            log.warning("시작 알림 실패 (수집은 계속): %s", e)

    def companies(self, items: list[dict]) -> dict:
        return self._call("기업 정보 전송", "POST", data=self._post({"action": "companies", "companies": items}),
                          headers={"Content-Type": "text/plain;charset=utf-8"})

    def report(self, reports: list[dict]) -> dict:
        # 상태 보고는 다시 보내면 '연속 0건' 횟수가 두 번 셀 수 있어 재시도하지 않는다 (실패해도 수집에는 영향 없음)
        return self._call("상태 보고", "POST", retry=False, data=self._post({"action": "report", "reports": reports}),
                          headers={"Content-Type": "text/plain;charset=utf-8"})

    @staticmethod
    def _unwrap(r: requests.Response) -> dict:
        r.raise_for_status()
        try:
            data = r.json()
        except ValueError:
            raise RuntimeError("Apps Script 응답이 JSON이 아닙니다. 웹앱 액세스 권한(모든 사용자)과 배포 URL을 확인하세요.")
        if not data.get("ok"):
            raise RuntimeError(data.get("error") or "Apps Script 오류")
        return data


# ─── 수집 ────────────────────────────────────────────────────────────────────
def lookup_companies(fx: Fetcher, col, items: list[dict], done: set[str], budget: list[int]) -> list[dict]:
    """아직 직원수를 모르는 기업만 확인한다. 이미 수집한 공고의 기업도 포함 (예전 공고에도 표시되게)"""
    out = []
    for it in items:
        name = it.get("company", "")
        if not name or name in done or budget[0] <= 0:
            continue
        try:
            info = col.company_info(fx, it)
        except Exception as e:
            log.warning("  기업 정보 확인 실패 %s (%s)", name, e)
            info = None
        if info:
            done.add(name)
            out.append({"name": name, **info})
        if info or it.get("company_url") or col.name == "jobkorea":
            budget[0] -= 1
    return out


def collect_target(fx: Fetcher, t: dict, settings: dict, known: set[str], limit: int,
                   companies: tuple[set[str], list[int], list[dict]] | None = None) -> tuple[list[dict], dict]:
    """반환: (보낼 공고 목록, 수집 상태 보고). 보고의 count는 필터 전 목록 건수 → Apps Script가 0건 연속을 감시"""
    col = resolve(t)
    browser = col.requires_browser or t.get("runner") == "browser"
    log.info("▶ %s  [파서 %s · %s]", t["name"], col.name, "browser" if browser else "requests")

    own_kw = split_list(t.get("keywords"))
    keywords = own_kw or (split_list(settings.get("keywords")) if col.keyword_filter else [])
    title_exclude = split_list(settings.get("title_exclude"))

    report = {"id": t.get("id"), "name": t["name"], "url": t["url"], "count": 0, "error": ""}
    try:
        items = col.list(fx, t, browser)
    except Exception as e:  # 한 사이트가 깨져도 나머지는 계속
        log.warning("  목록 수집 실패: %s", e)
        report["error"] = str(e)[:200]
        return [], report
    report["count"] = len(items)
    if not items:
        log.warning("  ⚠ 목록이 0건입니다. 사이트 구조가 바뀌었는지 확인하세요.")
    passed = [it for it in items if passes_prefilter(it, keywords, title_exclude)]
    fresh = [it for it in passed if norm_url(it["url"]) not in known][:limit]
    log.info("  목록 %d → 필터 통과 %d → 신규 %d", len(items), len(passed), len(fresh))

    if companies is not None:
        done, budget, found = companies
        got = lookup_companies(fx, col, passed, done, budget)
        found.extend(got)
        if got:
            log.info("  직원수 확인 %d곳", len(got))

    jobs = []
    for it in fresh:
        body = ""
        if not it.get("no_detail"):
            try:
                body = col.detail(fx, it, browser)
            except Exception as e:
                log.warning("  상세 실패 %s (%s)", it["url"], e)
        text = (f"[목록 정보] {it['extra']}\n\n" if it.get("extra") else "") + body
        job = {
            "url": norm_url(it["url"]),
            "title": it.get("title", ""),
            "company": it.get("company", ""),
            "location": it.get("location", ""),
            "deadline": it.get("deadline", ""),
            "workType": it.get("work_type", ""),
            "source": t["name"],
            "body": text[:MAX_BODY_CHARS],
            "images": it.get("images", [])[:8],
        }
        known.add(job["url"])
        jobs.append(job)
        log.debug("  - %s | %s (%d자, 이미지 %d)", job["company"], job["title"], len(text), len(job["images"]))
    return jobs, report


def send(gas: GasClient | None, batch: list[dict], dry_run: bool) -> int:
    if dry_run or gas is None:
        for j in batch:
            print(json.dumps({**j, "body": j["body"][:300] + ("…" if len(j["body"]) > 300 else ""), "images": j.get("images", [])[:3]},
                             ensure_ascii=False, indent=1))
        return len(batch)
    added = 0
    for i in range(0, len(batch), BATCH_SIZE):
        try:
            r = gas.ingest(batch[i:i + BATCH_SIZE])
        except RuntimeError as e:  # 한 묶음이 끝내 실패해도 나머지는 계속 보낸다 (못 보낸 공고는 다음 실행에서 다시 수집됨)
            log.error("  전송 실패 %d건: %s", len(batch[i:i + BATCH_SIZE]), e)
            continue
        log.info("  전송: 신규 %s건, 중복 %s건", r.get("added"), r.get("skipped"))
        added += int(r.get("added") or 0)
    return added


def main() -> int:
    ap = argparse.ArgumentParser(description="채용공고 하이브리드 수집기")
    ap.add_argument("--target", help="이름에 이 문자열이 들어간 대상만")
    ap.add_argument("--limit", type=int, help="대상당 최대 신규 공고 수 (기본: Config의 max_per_target)")
    ap.add_argument("--include-gas", action="store_true", help="방식이 gas인 대상도 수집")
    ap.add_argument("--dry-run", action="store_true", help="전송하지 않고 출력만")
    ap.add_argument("--try-url", help="Apps Script 없이 이 URL 하나만 모듈로 수집해 출력 (테스트용)")
    ap.add_argument("--parser", default="auto", help=f"--try-url과 함께: {', '.join(REGISTRY)} 또는 auto")
    ap.add_argument("--keywords", default="", help="--try-url과 함께: 키워드 필터 (쉼표 구분)")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()

    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")

    fx = Fetcher()
    try:
        if args.try_url:
            t = {"name": "try", "url": args.try_url, "parser": args.parser, "runner": "python",
                 "keywords": args.keywords}
            jobs, report = collect_target(fx, t, {}, set(), args.limit or 3)
            log.info("목록 %d건 (오류: %s)", report["count"], report["error"] or "없음")
            send(None, jobs, True)
            return 0

        url = os.environ.get("APPS_SCRIPT_URL", "").strip()
        token = os.environ.get("APPS_SCRIPT_TOKEN", "").strip()
        if not url:
            log.error("APPS_SCRIPT_URL 환경변수가 없습니다. (모듈만 시험하려면 --try-url 사용)")
            return 2

        gas = GasClient(url, token)
        state = gas.get_state()
        cfg = state["config"]
        settings = cfg.get("settings", {})
        known = {norm_url(u) for u in state.get("urls", [])}
        limit = args.limit or int(settings.get("max_per_target") or 20)
        runners = {"python", "browser"} | ({"gas"} if args.include_gas else set())

        targets = [t for t in cfg["targets"] if t.get("enabled") and t.get("runner") in runners]
        if args.target:
            targets = [t for t in targets if args.target in t["name"]]
        log.info("수집 대상 %d곳, 기존 URL %d개", len(targets), len(known))

        if not args.dry_run:
            gas.start()
        total, reports = 0, []
        # 웹앱이 예전 버전이면 companies 항목이 없다 → 직원수 확인을 건너뜀
        sized = set(state["companies"]) if "companies" in state else None
        budget = [COMPANY_LOOKUP_LIMIT]
        try:
            for t in targets:
                found: list[dict] = []
                jobs, report = collect_target(fx, t, settings, known, limit,
                                              None if sized is None else (sized, budget, found))
                reports.append(report)
                if found and not args.dry_run:
                    try:
                        gas.companies(found)
                    except Exception as e:
                        log.warning("  기업 정보 전송 실패 (수집은 계속): %s", e)
                if jobs:
                    total += send(gas, jobs, args.dry_run)
        finally:
            # 끝났다는 보고는 중간에 오류가 나도 보낸다 (대시보드가 '수집 중'에 멈춰 있지 않게).
            # 일부 대상만 돌린 시험 실행(--target)은 0건 감시 기록에서 빼고 종료만 알린다.
            if not args.dry_run:
                try:
                    gas.report([] if args.target else reports)
                except Exception as e:
                    log.warning("수집 상태 보고 실패: %s", e)
        log.info("완료: 신규 %d건 %s", total, "(dry-run, 전송 안 함)" if args.dry_run else "전송")
        return 0
    finally:
        fx.close()


if __name__ == "__main__":
    sys.exit(main())
