"""Response cache, rate limiter and the optional Redis layer (fakeredis; CI also runs them
against a real Redis service when REDIS_URL is set -- see test_cache_real_redis)."""

import asyncio
import os

import fakeredis
import pytest
from fastapi.testclient import TestClient

from app import cache, main
from app.config import settings
from app.store import Tracked, store


def _seed(n=3):
    store._ac.clear()
    for i in range(n):
        t = Tracked(
            hex=f"80{i:04x}", callsign=f"IGO{200 + i}", lat=20.0 + i, lon=75.0, alt_ft=30000, gs_kt=450.0
        )
        t.klass = {
            "airline": "IndiGo",
            "airline_icao": "IGO",
            "flight_no": f"6E{200 + i}",
            "dep": "DEL",
            "arr": "BOM",
            "status": "domestic",
        }
        store._ac[t.hex] = t


@pytest.fixture
def client():
    _seed()
    yield TestClient(main.app)
    store._ac.clear()


def _fake():
    return fakeredis.FakeAsyncRedis()


# ---- the in-process cache ----


def test_cached_body_matches_the_uncached_response(client, monkeypatch):
    monkeypatch.setattr(settings, "cache_ttl", 0.0)
    plain = {p: client.get(p).json() for p in ("/api/flights", "/api/stats")}
    monkeypatch.setattr(settings, "cache_ttl", 5.0)
    for p, want in plain.items():
        assert client.get(p).json() == want
        assert client.get(p).json() == want  # and again, from the cache
    assert plain["/api/flights"]["count"] == 3


def test_repeat_requests_build_once(client):
    for _ in range(5):
        assert client.get("/api/flights").status_code == 200
    assert cache.responses.builds == 1
    assert cache.responses.hits_l1 == 4


def test_cache_expires_and_rebuilds(client, monkeypatch):
    monkeypatch.setattr(settings, "cache_ttl", 0.05)
    client.get("/api/flights")
    _seed(5)
    assert client.get("/api/flights").json()["count"] == 3  # still the cached body
    import time

    time.sleep(0.08)
    assert client.get("/api/flights").json()["count"] == 5


def test_ttl_zero_disables_the_cache(client, monkeypatch):
    monkeypatch.setattr(settings, "cache_ttl", 0.0)
    client.get("/api/flights")
    _seed(4)
    assert client.get("/api/flights").json()["count"] == 4


async def test_concurrent_misses_build_once():
    calls = 0

    async def build() -> bytes:
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.05)
        return b"x"

    bodies = await asyncio.gather(*(cache.responses.get("k", build) for _ in range(25)))
    assert set(bodies) == {b"x"} and calls == 1


def test_health_reports_cache_state(client):
    client.get("/api/flights")
    c = client.get("/api/health").json()["cache"]
    assert c["builds"] == 1 and c["redis"] == "off" and c["ttl_s"] == settings.cache_ttl


# ---- Redis as the shared second layer ----


async def test_a_second_instance_reuses_the_first_ones_body():
    server = _fake()
    cache.use(server)
    a, b = cache.ResponseCache(), cache.ResponseCache()  # two processes sharing one Redis
    built = []

    def build() -> bytes:
        built.append(1)
        return b"snapshot"

    assert await a.get("flights", build) == b"snapshot"
    assert await b.get("flights", build) == b"snapshot"
    assert len(built) == 1 and b.hits_l2 == 1 and b.builds == 0
    ttl = await server.pttl("ifs:flights")
    assert 0 < ttl <= 1000  # Redis expires it on its own


class _Dead:
    """A Redis client whose every call fails, counting the attempts."""

    def __init__(self):
        self.calls = 0

    async def _boom(self, *a, **k):
        self.calls += 1
        raise ConnectionError("down")

    get = set = incr = expire = _boom


async def test_redis_outage_falls_back_and_stops_retrying():
    dead = _Dead()
    r = cache.use(dead)
    rc = cache.ResponseCache()
    assert await rc.get("k", lambda: b"v1") == b"v1"  # served despite the outage
    assert not r.available
    attempts = dead.calls
    rc.clear()
    assert await rc.get("k", lambda: b"v2") == b"v2"
    assert dead.calls == attempts  # cooling down: Redis not touched again
    assert rc.stats()["redis"] == "cooling-down"


async def test_redis_comes_back_after_the_cooldown(monkeypatch):
    monkeypatch.setattr(cache, "_COOLDOWN", 0.05)
    server = _fake()
    r = cache.use(server)
    r._fail("get", RuntimeError("blip"))
    assert not r.available and await r.get("ifs:k") is None  # skipped while cooling down
    await server.set("ifs:k", b"back")
    await asyncio.sleep(0.07)
    assert r.available and await r.get("ifs:k") == b"back"


# ---- rate limiting ----


def _limited(monkeypatch, n):
    monkeypatch.setattr(settings, "rate_limit_per_min", n)


def test_rate_limit_is_off_by_default(client):
    assert settings.rate_limit_per_min == 0
    assert all(client.get("/api/stats").status_code == 200 for _ in range(30))


def test_rate_limit_returns_429_with_retry_after(client, monkeypatch):
    _limited(monkeypatch, 3)
    codes = [client.get("/api/stats").status_code for _ in range(5)]
    assert codes == [200, 200, 200, 429, 429]
    r = client.get("/api/stats")
    assert r.json() == {"detail": "rate limit exceeded"}
    assert 1 <= int(r.headers["retry-after"]) <= 60


def test_only_the_api_is_rate_limited(client, monkeypatch):
    _limited(monkeypatch, 1)
    for _ in range(4):
        assert client.get("/metrics").status_code == 200
        assert client.get("/docs").status_code == 200


def test_clients_have_separate_budgets(client, monkeypatch):
    _limited(monkeypatch, 1)
    monkeypatch.setattr(settings, "trust_proxy_headers", True)
    a = {"x-forwarded-for": "9.9.9.9, 1.1.1.1"}  # spoofed first hop is ignored; last wins
    b = {"x-forwarded-for": "9.9.9.9, 2.2.2.2"}
    assert client.get("/api/stats", headers=a).status_code == 200
    assert client.get("/api/stats", headers=a).status_code == 429
    assert client.get("/api/stats", headers=b).status_code == 200


def test_forwarded_header_is_ignored_unless_trusted(client, monkeypatch):
    _limited(monkeypatch, 1)
    assert client.get("/api/stats", headers={"x-forwarded-for": "1.1.1.1"}).status_code == 200
    # a different spoofed value must NOT buy a fresh budget
    assert client.get("/api/stats", headers={"x-forwarded-for": "2.2.2.2"}).status_code == 429


async def test_instances_share_one_budget_through_redis(monkeypatch):
    _limited(monkeypatch, 3)
    cache.use(_fake())
    a, b = cache.RateLimiter(), cache.RateLimiter()
    seen = [
        (await a.check("c"))[0],
        (await b.check("c"))[0],
        (await a.check("c"))[0],
        (await b.check("c"))[0],
    ]
    assert seen == [True, True, True, False]  # 4th request over the shared limit of 3


async def test_rate_limit_falls_back_to_local_counting_when_redis_is_down(monkeypatch):
    _limited(monkeypatch, 2)
    cache.use(_Dead())
    lim = cache.RateLimiter()
    assert [(await lim.check("c"))[0] for _ in range(3)] == [True, True, False]


async def test_local_counter_memory_is_bounded(monkeypatch):
    _limited(monkeypatch, 5)
    lim = cache.RateLimiter()
    for i in range(10_050):
        await lim.check(f"ip{i}")
    assert len(lim._local) <= 10_000 + 60


# ---- a real Redis (CI service container); skipped locally unless REDIS_URL is exported ----


@pytest.mark.skipif(not os.environ.get("REDIS_URL"), reason="needs a real Redis (REDIS_URL)")
async def test_cache_and_limit_against_a_real_redis(monkeypatch):
    r = cache.connect(os.environ["REDIS_URL"])
    assert r is not None
    await r._c.flushdb()
    rc = cache.ResponseCache()
    assert await rc.get("real", lambda: b"one") == b"one"
    rc.clear()
    assert await rc.get("real", lambda: b"two") == b"one"  # served by Redis, not rebuilt
    _limited(monkeypatch, 2)
    lim = cache.RateLimiter()
    assert [(await lim.check("c"))[0] for _ in range(3)] == [True, True, False]
    await cache.close()
