# India Flight Status

[![CI](https://github.com/aman-singh01/india-flight-status/actions/workflows/ci.yml/badge.svg)](https://github.com/aman-singh01/india-flight-status/actions/workflows/ci.yml)
![Python](https://img.shields.io/badge/python-3.11-blue)
![FastAPI](https://img.shields.io/badge/FastAPI-009688)
![License](https://img.shields.io/badge/license-MIT-green)

Live status board for domestic flights over India, built on public ADS-B data. Each flight shows its phase, route, altitude and speed. With a schedule API key it also shows scheduled and estimated times, gate and delay.

**Live demo:** https://india-flight-status.onrender.com
(free tier, so the first request after a while can take 20 to 40 seconds to wake up)

![Status board](docs/board.png)

## Contents

- [Features](#features)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [How it works](#how-it-works)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [API](#api)
- [Tests and CI](#tests-and-ci)
- [Performance](#performance)
- [Deployment](#deployment)
- [Limitations](#limitations)
- [Privacy](#privacy)

## Features

| Feature | Description |
| --- | --- |
| Status board | One row per domestic flight with flight number, airline, aircraft, phase (En route, On approach, Boarding, Landed, Delayed, Cancelled, ...), route and a status line such as *"descending through 1,875 ft, 34 km ESE of Mumbai"*. Live ADS-B flights are merged with the Delhi airport schedule, so boarding and cancelled flights appear too. |
| Airport boards | Departures and arrivals for any airport, plus the takeoffs and landings actually seen on ADS-B in the last six hours. Every view has a shareable URL (`#airport/DEL`, `#flight/6E2361`, `#map`). |
| Live map | Aircraft drawn by heading and coloured by altitude, with smooth motion between updates and a trail for the selected flight. |
| Playback | Scrub through stored position history and replay at 60x to 900x. |
| Flight lookup | `GET /api/status/{ident}` finds a flight by flight number, registration or ICAO hex. |
| Monitoring | Prometheus metrics at `/metrics` and resolver stats at `/api/health`. |

| Airport board | Live map |
| --- | --- |
| ![Airport board](docs/airport.png) | ![Live map](docs/map.jpg) |

## Tech stack

| Layer | Tools |
| --- | --- |
| Backend | Python, FastAPI, WebSockets, SQLite |
| Frontend | Vanilla JavaScript, MapLibre GL (no build step) |
| Data | adsb.lol, adsb.fi, OpenSky, adsbdb, Delhi airport FIDS |
| Ops | Docker, GitHub Actions, Render, Fly.io, Prometheus metrics |

No API keys are required to run it.

## Architecture

```mermaid
flowchart LR
  subgraph Sources["ADS-B sources (merged by ICAO hex)"]
    A[adsb.lol]
    B[adsb.fi]
    E[OpenSky]
    C[readsb feeder]
    D[demo feed]
  end
  A --> I
  B --> I
  E --> I
  C --> I
  D --> I
  I[Ingest loop] --> S[(In-memory store + history)]
  S --> K[Classify: domestic + route]
  K --> R[Route resolver]
  R --> R0[(Shipped route seed)]
  R --> R1[adsbdb routeset]
  R --> R2[Schedule API, optional]
  K --> M[Flight record]
  F[Delhi FIDS scraper] --> SB[Schedule board]
  M --> MG[Merge ADS-B + schedule]
  SB --> MG
  MG --> WS[WebSocket /ws]
  MG --> API[REST /api]
  WS --> UI[Board + map]
  API --> UI
```

Design decisions and trade-offs are written up in [`docs/DECISIONS.md`](docs/DECISIONS.md).

## How it works

**Ingestion.** adsb.lol and adsb.fi are polled over a 12-point grid at about one request every 3 seconds, with `429` responses retried after `Retry-After`. OpenSky adds a second feeder network with MLAT, which roughly doubled the flights seen locally. All sources are merged by ICAO address, and aircraft are kept for `STALE_TTL` seconds so one weak sweep doesn't drop them.

**Route resolution.** About 1,000 resolved routes ship in `data/routes_seed.json`, so a cold start still has routes. New callsigns go to the free adsbdb routeset first, then to an optional AeroDataBox or FlightAware key. API calls are quota-capped and cached on disk.

**Domestic filter.** A flight counts as domestic only when both airports are in India. This also excludes international flights flown by Indian airlines.

**Schedule board.** A scraper for Delhi's open `dial-api` pulls about 1,000 legs per poll and keeps the 350 to 550 that fall in a -2h/+10h window. These are merged with ADS-B by flight number. In one evening sample (about 22:00 IST) the board showed 467 flights: 93 with a live position and 374 from the schedule only. Other major airports block plain HTTP clients, so only Delhi is scraped. `POST /ingest/fids` and [`tools/fids_push.py`](tools/) let you push other airports from an external scraper.

**Takeoff and landing detection.** [`movements.py`](backend/app/movements.py) compares each flight's latest report with the previous one and logs takeoffs, touchdowns, climb-outs and flights lost on approach. Each event is marked `observed` or `inferred`. "On the ground" uses speed as well as altitude, since a parked aircraft can report around 350 ft. On 16 hours of recorded tracks, 98% of lost-on-approach arrivals stayed down for the next 15 minutes and 9 of 10 climb-outs kept climbing.

**Smooth motion.** The browser moves each aircraft along its heading at ground speed at 20 fps and eases into each WebSocket update, so 25 to 40 second server sweeps still look continuous.

**Extending it.** A new ADS-B source is one `GridPollSource` subclass. A new schedule provider is one class with a `route(flight_no, callsign)` method.

## Getting started

### Local

```bash
cd backend
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env             # optional
uvicorn app.main:app --reload
```

Open http://localhost:8000. Set `SOURCES=demo` in `.env` to run with a synthetic feed and no network access.

### Docker

```bash
docker compose up --build
```

## Configuration

Settings live in `backend/.env`. See [`.env.example`](backend/.env.example) for the full list.

| Variable | Default | Description |
| --- | --- | --- |
| `SOURCES` | `adsblol,adsbfi,opensky` | Ingest sources: `adsblol`, `adsbfi`, `opensky`, `demo`, `readsb:<url>` |
| `OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET` | none | OpenSky OAuth client. Anonymous access is limited to 400 credits/day per IP. Some hosts, including Render, can't reach OpenSky. |
| `FIDS_SOURCES` | `del` | Airport schedule scrapers. Only `del` is implemented. |
| `POLL_INTERVAL` | `5` | WebSocket push interval in seconds |
| `STALE_TTL` | `210` | Seconds before an unseen aircraft is dropped |
| `MOVEMENTS_KEEP_HOURS` | `12` | How long takeoffs and landings are kept in memory |
| `PERSIST` / `DB_PATH` | `true` / `flights.db` | SQLite position history |
| `HISTORY_KEEP_HOURS` | `48` | Position history older than this is deleted hourly; `0` keeps everything |
| `WS_MAX_CLIENTS` | `500` | WebSocket clients accepted at once; more are refused with code 1013 |
| `CACHE_TTL` | `1.0` | Seconds a built `/api/flights` and `/api/stats` body is reused (the feed moves every 5 s or more); `0` disables |
| `REDIS_URL` | _(unset)_ | Optional `redis://host:6379/0`. Shares the response cache and rate-limit counters across instances; unset keeps everything in-process. If Redis goes down the app keeps serving from memory |
| `RATE_LIMIT_PER_MIN` | `0` | Requests per client per minute on `/api/*`, answered with `429` and `Retry-After`; `0` is off |
| `TRUST_PROXY_HEADERS` | `false` | Take the client IP from the last `X-Forwarded-For` hop. Set it with the rate limit when behind exactly one trusted proxy, otherwise every client looks like the proxy |
| `SCHEDULE_PROVIDER` | none | `aerodatabox` or `flightaware`, needs `SCHEDULE_API_KEY` |
| `SCHEDULE_ALL` | `false` | Query the schedule API for every flight, not only unresolved ones |
| `SCHEDULE_MAX_PER_HOUR` / `_PER_DAY` | `30` / `300` | Hard quota limits |

## API

| Endpoint | Description |
| --- | --- |
| `GET /api/flights` | Current domestic flights |
| `GET /api/flights/{hex}` | One flight with its position trail |
| `GET /api/airport/{iata}` | Departures and arrivals for an airport |
| `GET /api/airport/{iata}/movements` | Takeoffs and landings seen on ADS-B (`?hours=6&limit=100`) |
| `GET /api/status/{ident}` | Status by flight number, registration or hex |
| `GET /api/history/span`, `GET /api/history?at=` | Playback range and snapshot |
| `GET /api/airports`, `/api/airlines`, `/api/stats` | Reference data and breakdowns |
| `GET /api/health` | Counts, sources and resolver stats |
| `POST /ingest/fids` | Push airport schedule rows (token protected) |
| `GET /metrics` | Prometheus metrics |
| `WS /ws` | Full domestic flight list on every poll |

Interactive OpenAPI docs are at `/docs`.

## Tests and CI

```bash
pip install -r backend/requirements-dev.txt
pytest -q
ruff check backend/
black --check backend/app backend/tests
```

Tests cover the response cache, rate limiter and Redis fallback, classification, route inference, source normalisation, provider parsing, rate-limit handling, FIDS parsing and merge, and the takeoff/landing detector. [CI](.github/workflows/ci.yml) runs linting, formatting, tests and a Docker build on every push and pull request.

## Performance

Measured locally with autocannon against the synthetic `demo` feed (45 aircraft), 10 s per run, no errors. Per-request work was dominated by `nearest_place`, which scanned every airport for every aircraft; memoising it raised read throughput on `/api/flights` from about 106 to about 1,285 requests/s at 10 connections (2,228/s at 50), and cut p99 latency at 50 connections from about 774 ms to 30 ms. Figures are from one laptop and the demo feed, not the live deployment.

A second pass measured the response cache ([`app/cache.py`](backend/app/cache.py)) on a full-size feed: 650 synthetic domestic aircraft, one uvicorn worker, 20 connections, 10 s per run, no errors. Before it, every request rebuilt the flight list and re-validated every row through pydantic; now the serialized body is built once per `CACHE_TTL` and served as bytes.

| Endpoint | Before | After |
| --- | --- | --- |
| `/api/flights` | 59 req/s, p50 320 ms, p99 524 ms | 609 req/s, p50 29 ms, p99 83 ms |
| `/api/stats` | 160 req/s, p50 120 ms, p99 183 ms | 1,326 req/s, p50 14 ms, p99 28 ms |

The response bodies are identical to the uncached ones (same rows, keys and key order). The cost is up to `CACHE_TTL` seconds of staleness. These runs used the in-process cache only; the Redis layer is covered by tests against fakeredis and, in CI, a real Redis service, but I have not benchmarked it, and with a single instance it adds a network hop rather than speed. Its value is sharing the cache and the rate-limit budget when several instances run.

## Deployment

- **Render:** create a Blueprint from this repo. It uses [`render.yaml`](render.yaml). Free tier, no card needed.
- **Fly.io:** `fly launch --copy-config --no-deploy`, then `fly deploy` ([`fly.toml`](fly.toml), region `bom`). Add a schedule key with `fly secrets set SCHEDULE_API_KEY=...`.

## Limitations

- **Coverage.** The free feeds track about 200 to 250 aircraft over India. With Delhi's schedule that gives a board of roughly 400 to 560 flights, against about 2,800 domestic movements a day nationally. Other airports would need a private receiver, a paid aggregator or a data agreement.
- **Movement log.** It is in memory only (up to 12 hours), so a sleeping free host restarts empty. Arrivals are heard far more often than departures.
- **Schedule data.** Scheduled times, gates and delays need a schedule API key.
- **Air India callsigns.** Many Air India legs use ATC callsigns like `AIC2CE` that don't map to a flight number. A FlightAware key resolves these, or you can add them to [`data/callsign_flightno.json`](backend/data/callsign_flightno.json).
- **Route seed.** It is a snapshot. Airlines renumber flights seasonally, so it needs regenerating from time to time.

## Privacy

The hosted site counts visits with [GoatCounter](https://www.goatcounter.com), which sets no cookies and stores no IP addresses or personal profiles. It records the page, the referring site, the browser and screen size class, and the country, so the number of visitors can be reported. The counting script is served from this site (`frontend/goatcounter.js`, ISC licence); the only third-party request is the visit beacon to GoatCounter. Visits from localhost are not counted. To run without it, delete the `<script data-goatcounter>` tag from `frontend/index.html`.

## License

MIT, see [LICENSE](LICENSE). ADS-B data is used under each provider's community terms. Military and state aircraft positions are not published.
