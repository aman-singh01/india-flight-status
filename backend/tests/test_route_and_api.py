import time

from app import board, main, route
from app.models import flight_dict
from app.store import Tracked

# ---- route.schedule_summary ----


def test_schedule_summary_computes_delay(monkeypatch):
    monkeypatch.setitem(
        route._meta,
        "IGOTEST",
        {
            "sched_dep": "2026-08-30T08:30:00+00:00",
            "sched_arr": "2026-08-30T10:35:00+00:00",
            "est_arr": "2026-08-30T10:53:00+00:00",
            "sched_status": "EnRoute",
            "gate": "22",
            "terminal": "2",
        },
    )
    s = route.schedule_summary("IGOTEST")
    assert s["delay_min"] == 18
    assert s["gate"] == "22"
    assert route.schedule_summary("NOPE") is None


def test_get_falls_back_to_base_callsign_minus_op_suffix(monkeypatch):
    # ZZZ* is not in the shipped seed, so these assertions are hermetic
    monkeypatch.setitem(route._routes, "ZZZ674", {"dep": "DEL", "arr": "HYD"})
    assert route.get("ZZZ674P") == {"dep": "DEL", "arr": "HYD"}  # 1-letter suffix stripped
    assert route.get("ZZZ674PQ") == {"dep": "DEL", "arr": "HYD"}  # 2-letter suffix stripped
    assert route.get("ZZZ999X") is None  # no base route -> no false match


def test_flight_no_lookup_and_suffix_fallback(monkeypatch):
    assert route.flight_no("QQQ2CE") is None  # nothing resolved -> caller derives from callsign
    monkeypatch.setitem(route._flightno, "QQQ2CE", "AI865")
    assert route.flight_no("QQQ2CE") == "AI865"  # direct hit (opaque AI callsign -> marketed no.)
    monkeypatch.setitem(route._flightno, "QQQ400", "6E400")
    assert route.flight_no("QQQ400W") == "6E400"  # ATC suffix stripped, base callsign resolved


def test_enqueue_schedule_skips_when_route_known(monkeypatch):
    monkeypatch.setattr(route.settings, "schedule_all", False)
    monkeypatch.setitem(route._routes, "IGOKNOWN", {"dep": "DEL", "arr": "BOM"})
    route._sched_queued.discard("IGOKNOWN")
    route.enqueue_schedule("IGOKNOWN", "6E1")
    assert "IGOKNOWN" not in route._sched_queued


def test_quota_guard(monkeypatch):
    monkeypatch.setattr(route.settings, "schedule_max_per_hour", 2)
    monkeypatch.setattr(route.settings, "schedule_max_per_day", 5)
    route._sched_hits.clear()
    assert route._quota_ok()
    route._sched_hits.extend([time.time()] * 2)
    assert not route._quota_ok()  # hourly cap hit


# ---- models.flight_dict ----


def _tracked(**kw):
    t = Tracked(hex=kw.get("hex", "800abc"))
    t.callsign = kw.get("callsign", "IGO2416")
    t.type = kw.get("type", "A20N")
    t.lat, t.lon = kw.get("lat", 21.0), kw.get("lon", 78.0)
    t.alt_ft = kw.get("alt_ft", 36000)
    t.gs_kt = kw.get("gs_kt", 460.0)
    t.vs_fpm = kw.get("vs_fpm", 0)
    t.track_deg = kw.get("track_deg", 200.0)
    t.klass = kw.get("klass")
    return t


def test_flight_dict_none_when_not_domestic():
    assert flight_dict(_tracked(klass=None)) is None


def test_flight_dict_shape():
    t = _tracked(
        klass={
            "status": "domestic",
            "airline": "IndiGo",
            "airline_icao": "IGO",
            "flight_no": "6E2416",
            "dep": "DEL",
            "arr": "BOM",
            "dep_city": "New Delhi",
            "arr_city": "Mumbai",
            "route_src": "schedule",
        }
    )
    d = flight_dict(t)
    assert d["flight_no"] == "6E2416"
    assert d["dep"] == "DEL" and d["arr"] == "BOM"
    assert d["phase"] == "En route"
    assert "cruising" in d["phase_detail"]
    assert d["near"] is not None  # "N km DIR of <city>"


# ---- API handlers (called directly, no lifespan / network) ----


def test_domestic_flights_requires_full_route(monkeypatch):
    full = _tracked(
        hex="a1",
        klass={
            "status": "domestic",
            "airline": "IndiGo",
            "airline_icao": "IGO",
            "flight_no": "6E1",
            "dep": "DEL",
            "arr": "BOM",
        },
    )
    half = _tracked(
        hex="a2",
        klass={
            "status": "domestic",
            "airline": "IndiGo",
            "airline_icao": "IGO",
            "flight_no": "6E2",
            "dep": None,
            "arr": "BOM",
        },
    )
    monkeypatch.setattr(main.store, "_ac", {"a1": full, "a2": half}, raising=False)
    out = main.domestic_flights()
    nos = {f["flight_no"] for f in out}
    assert "6E1" in nos and "6E2" not in nos


async def test_health_handler(monkeypatch):
    monkeypatch.setattr(main.store, "_ac", {}, raising=False)
    h = await main.health()
    assert h["ok"] is True and "routes" in h


async def test_airports_and_airlines_handlers():
    ap = await main.airports()
    assert ap["count"] > 50 and any(a["iata"] == "DEL" for a in ap["airports"])
    al = await main.airlines()
    assert "IGO" in al and al["IGO"]["name"] == "IndiGo"


async def test_airport_board_handler(monkeypatch):
    dep = _tracked(
        hex="d1",
        klass={
            "status": "domestic",
            "airline": "IndiGo",
            "airline_icao": "IGO",
            "flight_no": "6E1",
            "dep": "DEL",
            "arr": "BOM",
        },
    )
    arr = _tracked(
        hex="a1",
        klass={
            "status": "domestic",
            "airline": "IndiGo",
            "airline_icao": "IGO",
            "flight_no": "6E2",
            "dep": "BLR",
            "arr": "DEL",
        },
    )
    other = _tracked(
        hex="o1",
        klass={
            "status": "domestic",
            "airline": "IndiGo",
            "airline_icao": "IGO",
            "flight_no": "6E3",
            "dep": "BLR",
            "arr": "BOM",
        },
    )
    monkeypatch.setattr(main.store, "_ac", {"d1": dep, "a1": arr, "o1": other}, raising=False)
    b = await main.airport_board("del")  # case-insensitive
    assert b["airport"]["iata"] == "DEL"
    assert [f["flight_no"] for f in b["departures"]] == ["6E1"]
    assert [f["flight_no"] for f in b["arrivals"]] == ["6E2"]
    assert b["count"] == 2

    import pytest
    from fastapi import HTTPException

    with pytest.raises(HTTPException):
        await main.airport_board("ZZZ")  # not an Indian airport -> 404


# ---- response schemas match the actual payloads ----


def test_schemas_validate_real_payloads():
    from app import schemas

    t = _tracked(
        klass={
            "status": "domestic",
            "airline": "IndiGo",
            "airline_icao": "IGO",
            "flight_no": "6E2416",
            "dep": "DEL",
            "arr": "BOM",
            "dep_city": "New Delhi",
            "arr_city": "Mumbai",
            "route_src": "schedule",
        }
    )
    d = flight_dict(t)
    schemas.Flight(**d)  # /api/flights row
    schemas.FlightDetail(**{**d, "track": [[1.0, 21.0, 78.0, 36000.0]]})
    schemas.FlightsResponse(count=1, flights=[d])
    schemas.Health(ok=True, tracked=1, domestic=1, sources="demo", routes=route.stats(), board=board.stats())
    schemas.AirportsResponse(
        count=1,
        airports=[{"iata": "DEL", "icao": "VIDP", "name": "x", "city": "Delhi", "lat": 1.0, "lon": 2.0}],
    )
    schemas.FlightStatus(query="6E1", found=False, reason="none")


async def test_health_reports_per_feed_status(monkeypatch):
    from app import ingest

    monkeypatch.setattr(main.store, "_ac", {}, raising=False)
    monkeypatch.setattr(ingest, "_feeds", {})
    ingest.record_feed("opensky", 0, "quota exhausted (429); retry in 5400s")
    ingest.record_feed("adsblol", 169, "6/12 cells rate-limited")
    h = await main.health()
    assert h["feeds"]["opensky"]["aircraft"] == 0
    assert "429" in h["feeds"]["opensky"]["note"]
    assert h["feeds"]["adsblol"]["aircraft"] == 169
    from app import schemas

    schemas.Health(**h)  # the payload matches the declared response model


def test_history_rejects_bad_parameters():
    from fastapi.testclient import TestClient

    from app import main

    client = TestClient(main.app)  # no lifespan: no ingest loop, no database
    assert client.get("/api/history", params={"at": 1_700_000_000}).status_code == 200
    for params in (
        {"at": "nan"},
        {"at": -5},
        {"at": 1_700_000_000, "window": 0},
        {"at": 1_700_000_000, "window": 10**9},
        {"at": 1_700_000_000, "window": "inf"},
    ):
        assert client.get("/api/history", params=params).status_code == 422, params
    assert client.get("/api/history").status_code == 422  # `at` is required


def test_websocket_refuses_clients_past_the_cap(monkeypatch):
    import pytest
    from fastapi.testclient import TestClient
    from starlette.websockets import WebSocketDisconnect

    from app import main

    client = TestClient(main.app)
    monkeypatch.setattr(main.settings, "ws_max_clients", 0)
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/ws"):
        pass


def test_responses_carry_security_headers():
    from fastapi.testclient import TestClient

    from app import main

    client = TestClient(main.app)
    for path in ("/api/airports", "/", "/api/status/6E203"):
        h = client.get(path).headers
        assert h["x-content-type-options"] == "nosniff"
        assert h["x-frame-options"] == "DENY"
        assert h["referrer-policy"] == "strict-origin-when-cross-origin"
        csp = h["content-security-policy"]
        assert "default-src 'self'" in csp and "object-src 'none'" in csp
        assert "frame-ancestors 'none'" in csp


def test_index_pins_maplibre_with_integrity_hashes():
    from pathlib import Path

    html = (Path(__file__).resolve().parents[2] / "frontend" / "index.html").read_text(encoding="utf-8")
    for needle in ("maplibre-gl.js", "maplibre-gl.css"):
        tag = next(line for line in html.splitlines() if needle in line)
        assert 'integrity="sha384-' in tag and 'crossorigin="anonymous"' in tag


def test_analytics_is_self_hosted_and_allowed_by_csp():
    from pathlib import Path

    from fastapi.testclient import TestClient

    from app import main

    root = Path(__file__).resolve().parents[2] / "frontend"
    html = (root / "index.html").read_text(encoding="utf-8")
    tag = next(line for line in html.splitlines() if "data-goatcounter" in line)
    assert 'src="goatcounter.js"' in tag  # served from this site, not a third-party host
    assert (root / "goatcounter.js").read_text(encoding="utf-8").lstrip().startswith("// GoatCounter")
    endpoint = tag.split('data-goatcounter="')[1].split('"')[0]
    origin = endpoint.rsplit("/count", 1)[0]
    csp = TestClient(main.app).get("/").headers["content-security-policy"]
    assert origin in csp.split("connect-src")[1].split(";")[0]


def test_live_positions_down_notice_is_wired_into_both_views():
    from pathlib import Path

    root = Path(__file__).resolve().parents[2] / "frontend"
    html = (root / "index.html").read_text(encoding="utf-8")
    js = (root / "app.js").read_text(encoding="utf-8")
    assert html.count('class="live-note') == 2  # one in the board view, one over the map
    assert "list.some((f) => f.position !== false && f.lat != null)" in js
    assert "updateLiveNote(list);" in js
    assert "n.textContent = down" in js  # plain text, never innerHTML
