"""Security headers for every HTTP response.

A pure ASGI middleware, so it adds no per-request task or buffering and does not touch
WebSocket connections. The Content-Security-Policy lists exactly what the page loads: its
own files, MapLibre from unpkg (also pinned with a Subresource Integrity hash in
index.html), and map tiles from Esri and Stadia.
"""

from __future__ import annotations

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .cache import limiter
from .config import settings

CSP = "; ".join(
    [
        "default-src 'self'",
        "script-src 'self' https://unpkg.com",
        "style-src 'self' 'unsafe-inline' https://unpkg.com",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data:",
        "connect-src 'self' ws: wss: https://server.arcgisonline.com https://tiles.stadiamaps.com "
        "https://india-flight-status.goatcounter.com",
        "worker-src blob:",
        "child-src blob:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ]
)

HEADERS: list[tuple[bytes, bytes]] = [
    (b"content-security-policy", CSP.encode()),
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"strict-origin-when-cross-origin"),
    (b"x-frame-options", b"DENY"),
    (b"permissions-policy", b"camera=(), microphone=(), geolocation=(), payment=()"),
    (b"strict-transport-security", b"max-age=31536000"),
]


class SecurityHeadersMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                present = {k.lower() for k, _ in message.get("headers", [])}
                message["headers"] = list(message.get("headers", [])) + [
                    h for h in HEADERS if h[0] not in present
                ]
            await send(message)

        await self.app(scope, receive, send_with_headers)


class RateLimitMiddleware:
    """Per-client request limit on /api/*, answering 429 + Retry-After past the budget.

    Pure ASGI like the middleware above; the counters live in `cache.limiter` (Redis when
    configured, so instances share one budget). Off unless RATE_LIMIT_PER_MIN > 0.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    @staticmethod
    def client_ip(scope: Scope) -> str:
        if settings.trust_proxy_headers:
            for k, v in scope.get("headers", []):
                if k == b"x-forwarded-for":
                    hop = v.decode("latin-1").split(",")[-1].strip()
                    if hop:
                        return hop[:64]
        client = scope.get("client")
        return client[0] if client else "unknown"

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or settings.rate_limit_per_min <= 0
            or not scope["path"].startswith("/api/")
        ):
            await self.app(scope, receive, send)
            return
        ok, retry = await limiter.check(self.client_ip(scope))
        if ok:
            await self.app(scope, receive, send)
            return
        body = b'{"detail":"rate limit exceeded"}'
        await send(
            {
                "type": "http.response.start",
                "status": 429,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                    (b"retry-after", str(retry).encode()),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})
