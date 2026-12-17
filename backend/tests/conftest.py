import sys
from pathlib import Path

# make `import app.*` work when pytest runs from the repo root
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest


@pytest.fixture(autouse=True)
def _clean_board():
    """The schedule board is a module global -- reset it around every test."""
    from app import board

    board._sources.clear()
    yield
    board._sources.clear()


@pytest.fixture(autouse=True)
def _clean_cache(monkeypatch):
    """The response cache, rate limiter and Redis handle are module globals -- reset them.

    CI exports REDIS_URL for the one real-Redis test; every other test must stay in-process
    (otherwise a lifespan-started app would share cached bodies between tests).
    """
    from app import cache
    from app.config import settings

    monkeypatch.setattr(settings, "redis_url", "")

    cache.responses.clear()
    cache.limiter.clear()
    cache._redis = None
    yield
    cache.responses.clear()
    cache.limiter.clear()
    cache._redis = None
