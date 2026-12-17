"""Response cache and rate limiter, in-process by default and Redis-backed when REDIS_URL is set.

Why: every `/api/flights` request used to rebuild the whole flight list and validate
~650 rows through pydantic, which capped one worker at ~60 requests/s. The feed only
changes every few seconds, so the serialized response is built once per
`CACHE_TTL` seconds and served as bytes.

Redis is an optional second layer, never a requirement:
  - cache:  L1 (this process) -> L2 (Redis, shared by every instance/worker) -> build.
  - limits: per-client request counters live in Redis so N instances share one budget;
            without Redis each process counts on its own.
Any Redis error fails open: the caller falls back to the in-process path, and Redis is
skipped for `_COOLDOWN` seconds so a dead server costs one timeout, not one per request.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any

from .config import settings

log = logging.getLogger("cache")

_COOLDOWN = 15.0  # seconds to leave Redis alone after an error


class Redis:
    """Thin fail-open wrapper around redis.asyncio (or any client with the same methods)."""

    def __init__(self, client: Any) -> None:
        self._c = client
        self._down_until = 0.0

    @property
    def available(self) -> bool:
        return time.monotonic() >= self._down_until

    def _fail(self, op: str, exc: Exception) -> None:
        if self.available:  # log the first failure of an outage, not every request
            log.warning("redis %s failed (%s); using in-process fallback for %ss", op, exc, _COOLDOWN)
        self._down_until = time.monotonic() + _COOLDOWN

    async def get(self, key: str) -> bytes | None:
        if not self.available:
            return None
        try:
            return await self._c.get(key)
        except Exception as e:  # noqa: BLE001 - any client/network error means "miss"
            self._fail("get", e)
            return None

    async def set(self, key: str, value: bytes, ttl: float) -> None:
        if not self.available:
            return
        try:
            await self._c.set(key, value, px=max(1, int(ttl * 1000)))
        except Exception as e:  # noqa: BLE001
            self._fail("set", e)

    async def hit(self, key: str, window: int) -> int | None:
        """Count one request in a fixed window; None if Redis cannot be reached."""
        if not self.available:
            return None
        try:
            n = await self._c.incr(key)
            if n == 1:
                await self._c.expire(key, window)
            return int(n)
        except Exception as e:  # noqa: BLE001
            self._fail("hit", e)
            return None

    async def aclose(self) -> None:
        try:
            await self._c.aclose()
        except Exception:  # noqa: BLE001
            pass


_redis: Redis | None = None


def connect(url: str = "") -> Redis | None:
    """Create the shared Redis handle from `url` (or REDIS_URL). Returns None if unset."""
    global _redis
    url = url or settings.redis_url
    if not url:
        _redis = None
        return None
    import redis.asyncio as aioredis  # imported lazily: the dependency is optional

    _redis = Redis(
        aioredis.from_url(url, socket_timeout=0.25, socket_connect_timeout=0.25, health_check_interval=30)
    )
    return _redis


def use(client: Any) -> Redis:
    """Install an already-built client (used by tests)."""
    global _redis
    _redis = Redis(client)
    return _redis


def current() -> Redis | None:
    return _redis


async def close() -> None:
    global _redis
    if _redis is not None:
        await _redis.aclose()
    _redis = None


class ResponseCache:
    """Cache of serialized response bodies keyed by name, with a short TTL."""

    def __init__(self) -> None:
        self._l1: dict[str, tuple[float, bytes]] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self.hits_l1 = self.hits_l2 = self.builds = 0

    def clear(self) -> None:
        self._l1.clear()
        self.hits_l1 = self.hits_l2 = self.builds = 0

    async def get(self, key: str, build: Callable[[], Awaitable[bytes] | bytes]) -> bytes:
        ttl = settings.cache_ttl
        if ttl <= 0:
            return await _call(build)
        now = time.monotonic()
        hit = self._l1.get(key)
        if hit and hit[0] > now:
            self.hits_l1 += 1
            return hit[1]
        # one builder per key at a time: concurrent misses wait instead of stampeding
        async with self._locks.setdefault(key, asyncio.Lock()):
            now = time.monotonic()
            hit = self._l1.get(key)
            if hit and hit[0] > now:
                self.hits_l1 += 1
                return hit[1]
            rkey = f"ifs:{key}"
            r = _redis
            body = await r.get(rkey) if r else None
            if body is not None:
                self.hits_l2 += 1
            else:
                body = await _call(build)
                self.builds += 1
                if r:
                    await r.set(rkey, body, ttl)
            self._l1[key] = (time.monotonic() + ttl, body)
            return body

    def stats(self) -> dict:
        return {
            "ttl_s": settings.cache_ttl,
            "l1_hits": self.hits_l1,
            "redis_hits": self.hits_l2,
            "builds": self.builds,
            "redis": "off" if _redis is None else ("up" if _redis.available else "cooling-down"),
        }


async def _call(build: Callable[[], Awaitable[bytes] | bytes]) -> bytes:
    out = build()
    if asyncio.iscoroutine(out):
        out = await out
    return out  # type: ignore[return-value]


responses = ResponseCache()


class RateLimiter:
    """Fixed-window per-client request limit. Shared across instances through Redis;
    per-process otherwise. `limit <= 0` disables it."""

    def __init__(self) -> None:
        self._local: dict[str, tuple[int, int]] = {}  # key -> (window id, count)

    def clear(self) -> None:
        self._local.clear()

    async def check(self, client: str) -> tuple[bool, int]:
        """Return (allowed, retry_after_seconds)."""
        limit, window = settings.rate_limit_per_min, 60
        if limit <= 0:
            return True, 0
        wid = int(time.time() // window)
        retry = window - int(time.time() % window)
        r = _redis
        n = await r.hit(f"ifs:rl:{client}:{wid}", window + 1) if r else None
        if n is None:  # no Redis, or it is down: count in this process
            if len(self._local) > 10_000:  # bound memory under an IP-rotating flood
                self._local = {k: v for k, v in self._local.items() if v[0] == wid}
            w, c = self._local.get(client, (wid, 0))
            n = (c + 1) if w == wid else 1
            self._local[client] = (wid, n)
        return n <= limit, retry


limiter = RateLimiter()
