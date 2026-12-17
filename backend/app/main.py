from __future__ import annotations

import asyncio
import hmac
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Header, HTTPException, Query, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from . import board, cache, db, metrics, schemas
from . import route as route_db
from .config import settings
from .domestic import _airlines, _airports
from .fids.base import normalize_pushed
from .ingest import feed_stats, run_ingest
from .models import flight_dict
from .movements import movement_log
from .security import RateLimitMiddleware, SecurityHeadersMiddleware
from .status import lookup as status_lookup
from .store import store
from .ws import manager, push_loop

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logging.getLogger("httpx").setLevel(logging.WARNING)  # don't log every grid request
log = logging.getLogger("app")


def domestic_flights() -> list[dict]:
    # ADS-B flights we can name a full route for, unioned with the scheduled board
    # (airport FIDS) so grounded / boarding / delayed / cancelled flights show too.
    # Routeless ADS-B ferry callsigns stay hidden but reachable via /api/status.
    out = (flight_dict(t) for t in store.all())
    adsb = [f for f in out if f and f["dep"] and f["arr"]]
    return board.merge(adsb)


def _json(body: bytes) -> Response:
    # A pre-serialized body skips FastAPI's per-request response_model validation (the
    # model is validated once, when the cached body is built); OpenAPI still shows it.
    return Response(content=body, media_type="application/json")


def _flights_body() -> bytes:
    fl = domestic_flights()
    return (
        schemas.FlightsResponse.model_validate({"count": len(fl), "flights": fl}).model_dump_json().encode()
    )


def _stats_body() -> bytes:
    fl = domestic_flights()
    by_airline: dict[str, int] = {}
    airborne = 0
    for f in fl:
        by_airline[f["airline"]] = by_airline.get(f["airline"], 0) + 1
        if (f["alt_ft"] or 0) > 1000:
            airborne += 1
    out = {
        "total": len(fl),
        "airborne": airborne,
        "by_airline": dict(sorted(by_airline.items(), key=lambda kv: -kv[1])),
    }
    return schemas.Stats.model_validate(out).model_dump_json().encode()


def payload() -> dict:
    return {"type": "flights", "ts": time.time(), "flights": domestic_flights()}


@asynccontextmanager
async def lifespan(app: FastAPI):
    await db.init()
    cache.connect()
    tasks = [
        asyncio.create_task(run_ingest()),
        asyncio.create_task(push_loop(max(2.0, settings.poll_interval), payload)),
        asyncio.create_task(route_db.resolver_loop()),
        asyncio.create_task(route_db.schedule_loop()),
        asyncio.create_task(board.refresh_loop()),
    ]
    log.info("started (sources=%s, poll=%ss)", settings.sources, settings.poll_interval)
    try:
        yield
    finally:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await cache.close()
        await db.close()


app = FastAPI(
    title="India Flight Status",
    version="0.1.0",
    summary="Live status of domestic flights over India, from public ADS-B data.",
    description=(
        "Every response is served straight from an in-memory store fed by a pluggable "
        "set of ADS-B sources. Routes come from the free adsbdb routeset, or a keyed "
        "schedule API when configured. See the repo README for architecture."
    ),
    lifespan=lifespan,
    openapi_tags=[
        {"name": "flights", "description": "The live domestic-flight feed."},
        {"name": "status", "description": "Look up one flight by number / registration / hex."},
        {"name": "history", "description": "Replay the sky from the persisted position history."},
        {"name": "reference", "description": "Bundled airport & airline data, aggregate stats."},
        {"name": "ops", "description": "Health and ingest/resolver stats."},
    ],
)
app.add_middleware(RateLimitMiddleware)
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in settings.cors_origins.split(",")],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health", response_model=schemas.Health, tags=["ops"])
async def health():
    """Service health plus tracked/domestic counts and route-resolver progress."""
    return {
        "ok": True,
        "tracked": len(store.all()),
        "domestic": len(domestic_flights()),
        "sources": settings.sources,
        "feeds": feed_stats(),
        "routes": route_db.stats(),
        "board": board.stats(),
        "movements": movement_log.stats(),
        "cache": cache.responses.stats(),
    }


@app.get("/api/flights", response_model=schemas.FlightsResponse, tags=["flights"])
async def flights():
    """Every domestic flight currently in coverage with a resolvable origin & destination."""
    return _json(await cache.responses.get("flights", _flights_body))


@app.get("/api/status/{query}", response_model=schemas.FlightStatus, tags=["status"])
async def flight_status(query: str):
    """Live status for a flight number (`6E203` / `AI2984` / `IGO203`), registration or ICAO hex.

    Works even for flights hidden from `/api/flights` (no resolvable route). Returns
    `found: false` with a reason when nothing in coverage matches.
    """
    return status_lookup(query)


@app.get("/api/flights/{hexid}", response_model=schemas.FlightDetail, tags=["flights"])
async def flight_detail(hexid: str):
    """One flight by ICAO hex, with its recent position trail."""
    t = store.get(hexid.lower())
    if t is None or not t.klass:
        raise HTTPException(status_code=404, detail="not a tracked domestic flight")
    d = flight_dict(t)
    assert d is not None
    d["track"] = [[round(ts), round(la, 5), round(lo, 5), al] for (ts, la, lo, al) in t.track]
    if settings.persist and len(d["track"]) < 5:
        d["track"] = await db.track_for(hexid.lower())
    return d


@app.get("/api/history/span", response_model=schemas.HistorySpan, tags=["history"])
async def history_span():
    """Time range and row count available in the position history table."""
    return await db.span()


@app.get("/api/history", response_model=schemas.HistorySnapshot, tags=["history"])
async def history(
    at: float = Query(..., ge=0, le=4_102_444_800, description="unix time to look up"),
    window: float = Query(240.0, gt=0, le=3600, description="how far back to look, in seconds"),
):
    """Every aircraft's last known position at unix time `at` (looking back `window` s)."""
    return {"at": round(at), "aircraft": await db.snapshot(at, window)}


_AIRPORT_BY_IATA = {a["iata"]: a for a in _airports}


@app.get("/api/airports", response_model=schemas.AirportsResponse, tags=["reference"])
async def airports():
    """The bundled Indian airport list used for route inference and place names."""
    return {"count": len(_airports), "airports": _airports}


@app.get("/api/airport/{code}", response_model=schemas.AirportBoard, tags=["flights"])
async def airport_board(code: str):
    """Departures and arrivals for one Indian airport, from the merged feed.

    Rich for Delhi (ADS-B + FIDS schedule); ADS-B-only elsewhere. 404 if `code`
    isn't a known Indian airport.
    """
    iata = code.strip().upper()
    ap = _AIRPORT_BY_IATA.get(iata)
    if ap is None:
        raise HTTPException(status_code=404, detail=f"unknown airport {iata!r}")
    fl = domestic_flights()

    def _key(f: dict) -> tuple:
        return ((f.get("schedule") or {}).get("sched_dep") or "", f.get("flight_no") or "")

    deps = sorted((f for f in fl if f.get("dep") == iata), key=_key)
    arrs = sorted((f for f in fl if f.get("arr") == iata), key=_key)
    return {
        "airport": ap,
        "departures": deps,
        "arrivals": arrs,
        "count": len(deps) + len(arrs),
    }


@app.get("/api/airport/{code}/movements", response_model=schemas.AirportMovements, tags=["flights"])
async def airport_movements(
    code: str,
    hours: float = Query(6.0, gt=0, le=24, description="look-back window; capped by MOVEMENTS_KEEP_HOURS"),
    limit: int = Query(100, ge=1, le=500),
):
    """Takeoffs and landings actually seen at one airport in the live ADS-B stream, newest first.

    Each carries a `basis` and a `confidence`: "observed" movements were seen happen
    (takeoff, touchdown); "inferred" ones are where coverage ended mid-climb or on final
    approach. In memory, so it covers only what this instance has watched since it
    started, and only where a receiver can hear aircraft low down.
    """
    iata = code.strip().upper()
    ap = _AIRPORT_BY_IATA.get(iata)
    if ap is None:
        raise HTTPException(status_code=404, detail=f"unknown airport {iata!r}")
    rows = movement_log.recent(iata, hours, limit)
    return {"airport": ap, "hours": hours, "count": len(rows), "movements": rows}


@app.get("/api/airlines", response_model=dict[str, schemas.AirlineInfo], tags=["reference"])
async def airlines():
    """Indian scheduled operators, keyed by ICAO callsign prefix."""
    return _airlines


@app.get("/api/stats", response_model=schemas.Stats, tags=["reference"])
async def stats():
    """Totals and a by-airline breakdown of the current domestic feed."""
    return _json(await cache.responses.get("stats", _stats_body))


@app.websocket("/ws")
async def ws_endpoint(websocket: WebSocket) -> None:
    if len(manager.active) >= settings.ws_max_clients:
        await websocket.close(code=1013)  # "try again later"
        return
    await manager.connect(websocket)
    try:
        await websocket.send_json(payload())
        while True:
            await websocket.receive_text()  # client pings; content ignored
    except WebSocketDisconnect:
        manager.disconnect(websocket)
    except Exception:
        manager.disconnect(websocket)


@app.post("/ingest/fids", response_model=schemas.IngestResult, tags=["ops"])
async def ingest_fids(payload: schemas.FidsIngest, authorization: str = Header(default="")):
    """Push one airport's FIDS rows (for a scraper run elsewhere -- the big airports
    bot-wall the app's host). Requires `Authorization: Bearer <FIDS_INGEST_TOKEN>`.
    Pushed rows expire after `FIDS_PUSH_TTL` seconds without a refresh.
    """
    if not settings.fids_ingest_token:
        raise HTTPException(status_code=503, detail="push ingest disabled (set FIDS_INGEST_TOKEN)")
    token = authorization.removeprefix("Bearer ").strip()
    if not hmac.compare_digest(token.encode(), settings.fids_ingest_token.encode()):
        raise HTTPException(status_code=401, detail="bad or missing ingest token")
    iata = payload.airport.strip().upper()
    if iata not in _AIRPORT_BY_IATA:
        raise HTTPException(status_code=422, detail=f"unknown airport {iata!r}")
    rows = [r for it in payload.flights if (r := normalize_pushed(iata, it.model_dump()))]
    total = board.ingest(f"push:{iata}", rows)
    log.info("fids push: %s -> %d rows (%d dropped)", iata, total, len(payload.flights) - len(rows))
    return {"airport": iata, "accepted": total, "dropped": len(payload.flights) - len(rows)}


@app.get("/metrics", include_in_schema=False)
async def prometheus_metrics():
    body, content_type = metrics.render()
    return Response(body, media_type=content_type)


_frontend = Path(__file__).resolve().parent.parent.parent / "frontend"
if _frontend.is_dir():
    app.mount("/", StaticFiles(directory=str(_frontend), html=True), name="frontend")
