"""사이트별 수집 모듈 레지스트리

새 기업 채용관 추가하기
  1) 이 폴더에 mycorp.py를 만들고 base.Collector를 상속해 list()/detail()을 구현
     (hyundai_kia.py = 브라우저 + JSON API, samsung.py = requests + JSON API 예시)
  2) 아래 REGISTRY에 등록
  3) Apps Script로도 돌리려면 backend/Collectors.gs의 COLLECTORS에 같은 이름으로 등록
  4) 대시보드 [⚙ 조건 설정 ▸ 수집 대상]에서 URL 추가 후 파서를 고르거나 auto(도메인으로 자동 선택)
"""
from .base import Collector, Fetcher, html_images, html_to_text, norm_url
from .generic import GenericCollector
from .hyundai_kia import HyundaiKiaCollector
from .jobkorea import JobkoreaCollector
from .samsung import SamsungCollector
from .saramin import SaraminCollector

REGISTRY: dict[str, Collector] = {c.name: c for c in [
    SaraminCollector(),
    JobkoreaCollector(),
    HyundaiKiaCollector(),
    SamsungCollector(),
    GenericCollector(),
]}


def resolve(target: dict) -> Collector:
    """대상의 파서: 지정값(auto 제외) → 도메인 자동 판별 → generic"""
    name = (target.get("parser") or "auto").strip()
    if name in REGISTRY:
        return REGISTRY[name]
    for c in REGISTRY.values():
        if c.matches(target["url"]):
            return c
    return REGISTRY["generic"]


__all__ = ["REGISTRY", "resolve", "Collector", "Fetcher", "html_images", "html_to_text", "norm_url"]
