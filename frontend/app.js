/* India Flight Status + live map */
"use strict";

const el = (id) => document.getElementById(id);

let _toastTimer = null;
function toast(msg, ms = 3500) {
  const t = el("toast");
  if (!t) return;
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => t.classList.remove("show"), ms);
}

/* ================================================================
 *  STATUS BOARD  (default screen: live status of every domestic flight)
 * ================================================================ */

const PHASE_COLORS = {
  "On ground": "#94a3b8",
  Departed: "#fb923c",
  "On approach": "#38bdf8",
  "En route": "#4ade80",
  Airborne: "#4ade80",
  Scheduled: "#a3a3a3",
  Boarding: "#c084fc",
  Delayed: "#f59e0b",
  Landed: "#64748b",
  Cancelled: "#ef4444",
  Diverted: "#ef4444",
};
const PHASE_ORDER = {
  Boarding: 0,
  "On approach": 1,
  Departed: 2,
  Delayed: 2,
  "En route": 3,
  Airborne: 3,
  Scheduled: 4,
  "On ground": 5,
  Landed: 6,
  Cancelled: 7,
  Diverted: 7,
};

const boardExpanded = new Set();
let feedTs = 0;
let feedLive = false;
let statusFallback = null; // {query, data} from /api/status when the filter matched no live row
let scope = { kind: "all", value: "" }; // "all" | "airport" (IATA) | "flight" (number)
const airportCity = new Map(); // IATA -> city, for the scope banner
fetch("/api/airports")
  .then((r) => r.json())
  .then((j) => {
    for (const a of j.airports || []) airportCity.set(a.iata, a.city);
    if (scope.kind === "airport") renderBoard();
  })
  .catch(() => {});

function fmt(n, s = "") {
  return n == null ? "—" : Number(n).toLocaleString() + s;
}
function ago(ts) {
  if (!ts) return "—";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  return Math.round(s / 3600) + " h ago";
}
function since(ts) {
  if (!ts) return "—";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (s < 3600) return Math.round(s / 60) + " min";
  return Math.floor(s / 3600) + " h " + Math.round((s % 3600) / 60) + " min";
}

function istTime(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" }) + " IST";
}
function delayText(min) {
  if (min == null) return null;
  if (min <= 0 && min > -3) return "on time";
  return min > 0 ? `${min} min late` : `${-min} min early`;
}

function boardMatch(f, q) {
  if (!q) return true;
  return [f.flight_no, f.callsign, f.airline, f.registration, f.dep, f.arr, f.phase]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .includes(q);
}

function sortBoard(list, mode) {
  const fno = (a, b) => (a.flight_no || "").localeCompare(b.flight_no || "", undefined, { numeric: true });
  const cmp = {
    status: (a, b) => ((PHASE_ORDER[a.phase] ?? 9) - (PHASE_ORDER[b.phase] ?? 9)) || fno(a, b),
    flight: fno,
    alt: (a, b) => (b.alt_ft || 0) - (a.alt_ft || 0),
    airline: (a, b) => (a.airline || "").localeCompare(b.airline || "") || fno(a, b),
  };
  return list.slice().sort(cmp[mode] || cmp.status);
}

function bxCell(k, v) {
  return `<div><span class="k">${k}</span><span class="v mono">${escHtml(v)}</span></div>`;
}

function boardRow(f) {
  const c = PHASE_COLORS[f.phase] || "#4ade80";
  const dep = f.dep || "";
  const arr = f.arr || "";
  const open = boardExpanded.has(f.hex);

  const arrow = '<span class="ar">→</span>';
  const ap = (c) => (c ? `<span class="apx" data-ap="${escHtml(c)}" title="${escHtml(c)} airport board">${escHtml(c)}</span>` : "");
  const routeShort =
    dep && arr ? `${ap(dep)}${arrow}${ap(arr)}`
    : arr ? `${arrow}${ap(arr)}`
    : dep ? `${ap(dep)}${arrow}`
    : '<span class="runknown">—</span>';

  const inferred = f.route_src === "inferred" ? " (inferred)" : "";
  const routeText =
    f.dep_city && f.arr_city
      ? `${f.dep_city} → ${f.arr_city}`
      : dep && arr
        ? `${dep} → ${arr}${inferred}`
        : arr
          ? `→ ${arr}${inferred}`
          : dep
            ? `${dep} →`
            : "unknown";
  const s = f.schedule;
  const schedCells =
    s && (s.sched_dep || s.sched_arr)
      ? bxCell("Sched. dep", istTime(s.sched_dep) || "—") +
        bxCell("Sched. arr", istTime(s.sched_arr) || "—") +
        bxCell("Est. arrival", istTime(s.est_arr) || "—") +
        bxCell("Delay", delayText(s.delay_min) || "—")
      : "";
  const delayChip =
    s && s.delay_min != null && s.delay_min >= 10
      ? ` <span class="bdelay">+${escHtml(s.delay_min)}m</span>`
      : "";
  const hasPos = f.lat != null;
  const liveCells = hasPos
    ? bxCell("Altitude", fmt(f.alt_ft, " ft")) +
      bxCell("Ground speed", fmt(f.gs_kt, " kt")) +
      bxCell("Vertical rate", fmt(f.vs_fpm, " fpm")) +
      bxCell("Heading", f.track_deg == null ? "—" : f.track_deg + "°") +
      bxCell("Position", f.lat + ", " + f.lon)
    : bxCell("Source", "airport schedule (no transponder in view)");
  const exp = open
    ? `<div class="brow-exp">
         <div class="bx-grid">
           ${bxCell("Route", routeText)}
           ${liveCells}
           ${bxCell("Callsign", f.callsign || "—")}
           ${bxCell("Registration", f.registration || "—")}
           ${hasPos ? bxCell("Tracked for", since(f.first_seen)) : ""}
           ${schedCells}
         </div>
         <div class="brow-act">
           ${hasPos ? `<button class="sv-track" data-track="${escHtml(f.hex)}">Track on map →</button>` : ""}
           ${f.flight_no ? `<button class="bshare" data-share="${escHtml(f.flight_no)}">🔗 link to this flight</button>` : ""}
         </div>
       </div>`
    : "";
  return `<div class="brow${open ? " x" : ""}" data-hex="${escHtml(f.hex)}">
    <button class="brow-main">
      <span class="bf">
        <span class="bf-no">${escHtml(f.flight_no || f.callsign || f.hex)}</span>
        <span class="bf-sub">${escHtml([f.airline, f.type].filter(Boolean).join(" · "))}</span>
      </span>
      <span class="bbadge" style="--c:${c}">${escHtml(f.phase)}</span>
      <span class="broute mono">${routeShort}${delayChip}</span>
      <span class="bpos">${escHtml(f.phase_detail)}${f.near ? " · " + escHtml(f.near) : ""}</span>
    </button>${exp}
  </div>`;
}

function inScope(f) {
  if (scope.kind === "airport") return f.dep === scope.value || f.arr === scope.value;
  if (scope.kind === "flight") {
    const v = scope.value.toUpperCase();
    return (f.flight_no || "").toUpperCase() === v || (f.callsign || "").toUpperCase() === v;
  }
  return true;
}

function renderScopeBanner() {
  const b = el("board-scope");
  if (!b) return;
  if (scope.kind === "all") {
    b.className = "hidden";
    b.innerHTML = "";
    return;
  }
  b.className = "";
  const back = `<a class="scope-back" href="#status">&times; all flights</a>`;
  if (scope.kind === "airport") {
    const inScoped = state.flights.filter(inScope);
    const d = inScoped.filter((f) => f.dep === scope.value).length;
    const a = inScoped.filter((f) => f.arr === scope.value).length;
    const city = airportCity.get(scope.value);
    b.innerHTML =
      `<span class="scope-h">&#9992; ${city ? escHtml(city) + " &middot; " : ""}${escHtml(scope.value)}</span>` +
      `<span class="scope-sub">${d} departures &middot; ${a} arrivals</span>${back}`;
  } else {
    const hit = state.flights.find(inScope);
    b.innerHTML =
      `<span class="scope-h">${escHtml(scope.value)}</span>` +
      `<span class="scope-sub">${hit ? [hit.airline, hit.phase].filter(Boolean).map(escHtml).join(" &middot; ") : "not on the live board"}</span>${back}`;
  }
}

function renderBoard() {
  const listEl = el("board-list");
  if (!listEl) return;
  const q = (el("board-filter").value || "").trim().toLowerCase();
  const sortMode = el("board-sort").value;
  const base = state.flights.filter(inScope).filter((f) => boardMatch(f, q));

  el("board-count").textContent = scope.kind === "all" ? state.flights.length : base.length;
  el("board-air").textContent = base.filter((f) => (f.alt_ft || 0) > 1000).length;
  updateBoardAge();
  const conn = el("board-conn");
  conn.textContent = feedLive ? "● live" : "connecting…";
  conn.className = "board-conn" + (feedLive ? " ok" : "");
  renderScopeBanner();

  // auto-expand a uniquely-scoped flight so a #flight/ link opens it ready to read
  if (scope.kind === "flight" && base.length === 1) boardExpanded.add(base[0].hex);

  const keep = listEl.scrollTop;
  loadMovements();
  if (scope.kind === "airport" && base.length) {
    const sec = (label, rows) =>
      rows.length
        ? `<div class="bsub">${label} (${rows.length})</div>` + sortBoard(rows, sortMode).map(boardRow).join("")
        : "";
    listEl.innerHTML =
      movementsHtml() +
      sec("&#8593; Departures", base.filter((f) => f.dep === scope.value)) +
      sec("&#8595; Arrivals", base.filter((f) => f.arr === scope.value));
    statusFallback = null;
  } else if (base.length) {
    listEl.innerHTML = sortBoard(base, sortMode).map(boardRow).join("");
    statusFallback = null;
  } else if (scope.kind === "flight") {
    if (!statusFallback || statusFallback.query !== scope.value.toLowerCase()) lookupOne(scope.value);
    listEl.innerHTML =
      `<div class="board-empty">${escHtml(scope.value)} isn't on the live board right now.` +
      (statusFallback && statusFallback.query === scope.value.toLowerCase()
        ? renderFallback(statusFallback.data)
        : "") +
      `</div>`;
  } else if (q) {
    const canLookup = /^[0-9a-z]{2}[0-9a-z]*\d/i.test(q);
    listEl.innerHTML =
      `<div class="board-empty">No flight in the live list matches “${escHtml(q)}”.` +
      (canLookup ? ` <button id="board-lookup">Look it up anyway &rarr;</button>` : "") +
      (statusFallback && statusFallback.query === q ? renderFallback(statusFallback.data) : "") +
      `</div>`;
    const lk = el("board-lookup");
    if (lk) lk.addEventListener("click", () => lookupOne(q));
  } else if (scope.kind === "airport") {
    listEl.innerHTML =
      `<div class="board-empty">No flights to or from ${escHtml(scope.value)} in coverage right now.</div>` +
      movementsHtml();
  } else {
    listEl.innerHTML = `<div class="board-empty">Waiting for the feed…</div>`;
  }
  listEl.scrollTop = keep;
}

// ---- takeoffs / landings the ADS-B feed actually showed at the scoped airport ----
let movements = { iata: "", at: 0, rows: [], busy: false };
const MV_HOW = {
  takeoff: "took off",
  "climb-out": "first heard climbing out",
  touchdown: "landed",
  "lost-on-approach": "last heard on final approach",
};
// Every value that came from the API, the URL or the filter box goes through this before it is
// put in innerHTML: feed text (callsigns, scraped airport boards) is not trusted.
function escHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function loadMovements() {
  if (scope.kind !== "airport") return;
  const iata = scope.value;
  if (movements.busy || (movements.iata === iata && Date.now() - movements.at < 45000)) return;
  movements.busy = true;
  fetch(`/api/airport/${iata}/movements?hours=6`)
    .then((r) => (r.ok ? r.json() : { movements: [] }))
    .catch(() => ({ movements: [] }))
    .then((j) => {
      movements = { iata, at: Date.now(), rows: j.movements || [], busy: false };
      if (scope.kind === "airport" && scope.value === iata) renderBoard();
    });
}

function movementRow(m) {
  const t = new Date(m.ts * 1000).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  });
  const dep = m.kind === "departure";
  const who = escHtml([m.flight_no || m.callsign || m.hex, m.airline].filter(Boolean).join(" · "));
  const other = m.other
    ? ` ${dep ? "to" : "from"} <span class="apx" data-ap="${escHtml(m.other)}">${escHtml(m.other)}</span>`
    : "";
  return (
    `<div class="mv"><span class="mv-t mono">${t}</span>` +
    `<span class="mv-k ${dep ? "dep" : "arr"}">${dep ? "&#8593;" : "&#8595;"}</span>` +
    `<span class="mv-f"><b>${who}</b>${other}</span>` +
    `<span class="mv-b ${escHtml(m.confidence)}" title="${m.confidence === "observed" ? "seen happen" : "inferred: coverage ended"}">` +
    `${MV_HOW[m.basis] || escHtml(m.basis)}</span></div>`
  );
}

// shown first, newest few only: below a 400-row Delhi board nobody would scroll to find it
let mvExpanded = false;
const MV_PREVIEW = 6;

function movementsHtml() {
  if (scope.kind !== "airport" || movements.iata !== scope.value) return "";
  const rows = movements.rows;
  const head = `<div class="bsub">&#128225; Seen on ADS-B &middot; last 6 h (${rows.length})</div>`;
  if (!rows.length)
    return head + `<div class="mv-empty">No takeoffs or landings heard at ${escHtml(scope.value)} since this server started watching.</div>`;
  const more =
    rows.length > MV_PREVIEW
      ? `<button class="mv-more" data-mvmore>${mvExpanded ? "show fewer" : "show all " + rows.length}</button>`
      : "";
  return head + (mvExpanded ? rows : rows.slice(0, MV_PREVIEW)).map(movementRow).join("") + more;
}

function updateBoardAge() {
  const e = el("board-upd");
  if (e) e.textContent = feedTs ? "updated " + ago(Math.round(feedTs / 1000)) : "—";
}
setInterval(updateBoardAge, 1000);

async function lookupOne(q) {
  try {
    const d = await (await fetch("/api/status/" + encodeURIComponent(q))).json();
    statusFallback = { query: q.toLowerCase(), data: d };
    renderBoard();
  } catch {}
}
function renderFallback(d) {
  if (d.found) {
    return `<div class="board-fallback">
      <b>${escHtml(d.flight_no)}</b> · ${escHtml(d.airline || "?")} · ${escHtml(d.status)} · ${escHtml(d.detail)}${d.near ? " · " + escHtml(d.near) : ""}
      <button class="sv-track" data-track="${escHtml(d.hex)}">Track on map &rarr;</button>
    </div>`;
  }
  return `<div class="board-fallback err">${escHtml(d.reason)}</div>`;
}

el("board-filter").addEventListener("input", renderBoard);
el("board-sort").addEventListener("change", renderBoard);
el("board-list").addEventListener("click", (e) => {
  if (e.target.closest("[data-mvmore]")) {
    mvExpanded = !mvExpanded;
    renderBoard();
    return;
  }
  const apEl = e.target.closest("[data-ap]");
  if (apEl) {
    location.hash = "#airport/" + apEl.dataset.ap;
    return;
  }
  const shareEl = e.target.closest("[data-share]");
  if (shareEl) {
    location.hash = "#flight/" + encodeURIComponent(shareEl.dataset.share);
    return;
  }
  const track = e.target.closest("[data-track]");
  if (track) {
    trackOnMap(track.dataset.track);
    return;
  }
  const row = e.target.closest(".brow");
  if (!row) return;
  const hex = row.dataset.hex;
  boardExpanded.has(hex) ? boardExpanded.delete(hex) : boardExpanded.add(hex);
  renderBoard();
});

/* view switching */
function showView(name) {
  const status = name !== "map";
  el("status-view").classList.toggle("hidden", !status);
  el("map-view").classList.toggle("hidden", status);
  if (!status) {
    ensureMap();
    if (map) setTimeout(() => map.resize(), 40);
  }
}
document.querySelectorAll(".view-switch").forEach((b) =>
  b.addEventListener("click", () => {
    location.hash = b.dataset.goto === "map" ? "#map" : "#status";
  })
);
// honour the URL hash: #map, #status, #airport/DEL, #flight/6E2361 — all shareable
function viewFromHash() {
  const h = location.hash.replace(/^#/, "");
  if (h === "map") {
    showView("map");
    return;
  }
  const slash = h.indexOf("/");
  const kind = slash < 0 ? h : h.slice(0, slash);
  const val = slash < 0 ? "" : decodeURIComponent(h.slice(slash + 1));
  if (kind === "airport" && /^[A-Za-z]{3}$/.test(val)) {
    scope = { kind: "airport", value: val.toUpperCase() };
  } else if (kind === "flight" && val) {
    scope = { kind: "flight", value: val.trim().toUpperCase() };
  } else {
    scope = { kind: "all", value: "" };
  }
  showView("status");
  renderBoard();
}
addEventListener("hashchange", viewFromHash);
// defer the first run to after layout so a direct #map load gives the map a sized container
requestAnimationFrame(() => {
  try {
    viewFromHash();
  } catch (e) {
    console.error(e);
  }
});

async function trackOnMap(hex) {
  if (location.hash !== "#map") location.hash = "#map";
  showView("map");
  ensureMap();
  // wait until the map has drawn this aircraft, then select + fly to it
  for (let i = 0; i < 40 && !(planes && planes.get(hex)); i++) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (planes && planes.get(hex)) selectFlight(hex);
}

/* ================================================================
 *  MAP VIEW  (lazy: only built the first time it is shown)
 * ================================================================ */

const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services";
const STADIA = "https://tiles.stadiamaps.com/tiles";
const OMT_ATTR =
  '&copy; <a href="https://stadiamaps.com/">Stadia Maps</a> ' +
  '&copy; <a href="https://openmaptiles.org/">OpenMapTiles</a> ' +
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

function rasterStyle(layers, bg) {
  const sources = {};
  const lyrs = [{ id: "bg", type: "background", paint: { "background-color": bg } }];
  layers.forEach((l, i) => {
    sources["s" + i] = {
      type: "raster",
      tiles: [l.url],
      tileSize: l.tileSize || 256,
      maxzoom: l.maxzoom || 19,
      attribution: l.attribution || "",
    };
    lyrs.push({ id: "s" + i, type: "raster", source: "s" + i });
  });
  return { version: 8, sources, layers: lyrs };
}

const STYLES = {
  dark: rasterStyle(
    [{ url: STADIA + "/alidade_smooth_dark/{z}/{x}/{y}@2x.png", tileSize: 256, maxzoom: 20, attribution: OMT_ATTR }],
    "#0a0c12"
  ),
  light: rasterStyle(
    [{ url: STADIA + "/alidade_smooth/{z}/{x}/{y}@2x.png", tileSize: 256, maxzoom: 20, attribution: OMT_ATTR }],
    "#eceff3"
  ),
  satellite: rasterStyle(
    [
      { url: ESRI + "/World_Imagery/MapServer/tile/{z}/{y}/{x}", maxzoom: 19, attribution: "Imagery &copy; Esri" },
      { url: ESRI + "/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", maxzoom: 19 },
    ],
    "#0a0c12"
  ),
};

const ALT_BANDS = [
  [0, "#94a3b8"], [3000, "#f87171"], [10000, "#fb923c"],
  [20000, "#fbbf24"], [30000, "#4ade80"], [38000, "#38bdf8"],
];
function bandColor(alt) {
  let c = ALT_BANDS[0][1];
  for (const [floor, col] of ALT_BANDS) if ((alt || 0) >= floor) c = col;
  return c;
}

const SILHOUETTE = {
  jet:
    "M16 1.5 C17 1.7 17.6 3.3 17.7 5.6 L17.9 12.8 L30.6 19.2 L31 20.6 L18 18.8 " +
    "L18.1 25.4 L21.8 28.4 L22.1 29.5 L17.2 29.4 L16 30.8 L14.8 29.4 L9.9 29.5 " +
    "L10.2 28.4 L13.9 25.4 L14 18.8 L1 20.6 L1.4 19.2 L14.1 12.8 L14.3 5.6 " +
    "C14.4 3.3 15 1.7 16 1.5 Z",
  prop:
    "M16 3 C16.8 3.2 17.3 4.4 17.4 6.2 L17.5 13 L29 14.6 L29.3 16 L17.5 16.2 " +
    "L17.6 24.2 L20.9 27 L21.1 28.1 L16 27.7 L10.9 28.1 L11.1 27 L14.4 24.2 " +
    "L14.5 16.2 L2.7 16 L3 14.6 L14.5 13 L14.6 6.2 C14.7 4.4 15.2 3.2 16 3 Z",
};
const CAT_SIZE = { prop: 22, jet: 27, heavy: 33 };
function category(type) {
  const t = (type || "").toUpperCase();
  if (/^(AT[0-9]|AT4|AT7|DH8|SF3|J41|E12|E19|B19|C208|D22|L410|BE[0-9])/.test(t)) return "prop";
  if (/^(B74|B75|B76|B77|B78|A30|A31|A33|A34|A35|A38|IL9|MD1|DC1)/.test(t)) return "heavy";
  return "jet";
}

const state = { flights: [], selected: null, detailTimer: null, airlineKeys: "", basemap: "dark" };
const planes = new Map();
let map = null;
let mapReady = false;
let mapInited = false;

function ensureMap() {
  if (mapReady) return;
  mapReady = true;

  try {
    map = new maplibregl.Map({
      container: "map",
      style: STYLES.dark,
      center: [80.9, 22.6],
      zoom: 4.4,
      minZoom: 3,
      maxBounds: [[58, 2], [102, 40]],
      attributionControl: { compact: true },
    });
  } catch (e) {
    // no WebGL (e.g. a headless or locked-down browser) -- the board still works
    console.error("map init failed:", e);
    map = null;
    return;
  }
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
  map.on("error", (e) => console.warn("map error:", e && e.error));

  document.querySelectorAll("#basemap button").forEach((b) =>
    b.addEventListener("click", () => setBasemap(b.dataset.style))
  );
  wirePlayback();

  const start = async () => {
    if (mapInited) return;
    mapInited = true;
    initOverlay();
    map.on("click", closeDetail);
    try {
      const a = await (await fetch("/api/airports")).json();
      airports = a.airports || [];
    } catch {}
    render(); // draw markers from whatever the feed already has
    drawOverlay();
  };
  // don't gate on the basemap style loading -- markers, the overlay and the feed
  // work from the map's initial transform alone.
  map.on("load", start);
  setTimeout(start, 400);
}

/* ---- plane markers with smooth dead-reckoned motion ---- */

function planeElement(cat) {
  const d = document.createElement("div");
  d.className = "plane";
  const s = CAT_SIZE[cat];
  d.innerHTML =
    `<svg viewBox="0 0 32 32" width="${s}" height="${s}" aria-hidden="true">` +
    `<path d="${SILHOUETTE[cat === "prop" ? "prop" : "jet"]}" fill="currentColor" ` +
    `stroke="#fff" stroke-opacity="0.92" stroke-width="1.15" ` +
    `stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  return d;
}

function upsertPlane(f) {
  const now = Date.now();
  let p = planes.get(f.hex);
  const cat = category(f.type);
  if (!p) {
    const elm = planeElement(cat);
    elm.addEventListener("click", (ev) => {
      ev.stopPropagation();
      selectFlight(f.hex);
    });
    const marker = new maplibregl.Marker({ element: elm, rotationAlignment: "map" })
      .setLngLat([f.lon, f.lat])
      .addTo(map);
    p = { marker, cat, disp: [f.lat, f.lon] };
    planes.set(f.hex, p);
  } else if (cat !== p.cat) {
    p.cat = cat;
    const s = CAT_SIZE[cat];
    const svg = p.marker.getElement().querySelector("svg");
    svg.setAttribute("width", s);
    svg.setAttribute("height", s);
    svg.querySelector("path").setAttribute("d", SILHOUETTE[cat === "prop" ? "prop" : "jet"]);
  }
  p.prevDisp = p.disp ? p.disp.slice() : null;
  p.easeStart = now;
  p.anchorTs = now;
  p.f = f;
  p.marker.setRotation(f.track_deg == null ? 0 : f.track_deg);
  const elm = p.marker.getElement();
  elm.style.color = bandColor(f.alt_ft);
  elm.classList.toggle("sel", f.hex === state.selected);
}

function deadReckon(f, ageSec) {
  const gs = f.gs_kt || 0;
  if (!gs || f.track_deg == null) return [f.lat, f.lon];
  const trk = (f.track_deg * Math.PI) / 180;
  const nm = (gs * ageSec) / 3600;
  const dLat = (nm / 60) * Math.cos(trk);
  const dLon = ((nm / 60) * Math.sin(trk)) / Math.cos((f.lat * Math.PI) / 180);
  return [f.lat + dLat, f.lon + dLon];
}

function tick() {
  if (!map) return;
  const now = Date.now();
  for (const p of planes.values()) {
    if (!p.f) continue;
    const age = Math.min(25, (now - p.anchorTs) / 1000);
    let [la, lo] = deadReckon(p.f, age);
    if (p.prevDisp) {
      const k = Math.min(1, (now - p.easeStart) / 700);
      la = p.prevDisp[0] + (la - p.prevDisp[0]) * k;
      lo = p.prevDisp[1] + (lo - p.prevDisp[1]) * k;
      if (k >= 1) p.prevDisp = null;
    }
    p.disp = [la, lo];
    p.marker.setLngLat([lo, la]);
  }
}
setInterval(tick, 50);

/* ---- canvas overlay: airports + selected-flight trail ---- */

const overlay = { canvas: null, ctx: null };
let airports = [];
const trailCoords = { list: [] };

function initOverlay() {
  const c = document.createElement("canvas");
  c.id = "overlay-canvas";
  el("map").appendChild(c);
  overlay.canvas = c;
  overlay.ctx = c.getContext("2d");
  sizeOverlay();
  map.on("move", drawOverlay);
  map.on("resize", () => {
    sizeOverlay();
    drawOverlay();
  });
  if (window.ResizeObserver) {
    new ResizeObserver(() => {
      sizeOverlay();
      drawOverlay();
    }).observe(el("map"));
  }
}

function sizeOverlay() {
  const r = el("map").getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  overlay.canvas.width = r.width * dpr;
  overlay.canvas.height = r.height * dpr;
  overlay.canvas.style.width = r.width + "px";
  overlay.canvas.style.height = r.height + "px";
  overlay.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function drawOverlay() {
  const ctx = overlay.ctx;
  if (!ctx) return;
  const r = el("map").getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return;
  ctx.clearRect(0, 0, r.width, r.height);
  const z = map.getZoom();
  const dark = state.basemap !== "light";

  const dot = dark ? "rgba(255,255,255,0.30)" : "rgba(20,30,50,0.45)";
  ctx.fillStyle = dot;
  for (const a of airports) {
    const p = map.project([a.lon, a.lat]);
    if (p.x < -30 || p.y < -30 || p.x > r.width + 30 || p.y > r.height + 30) continue;
    ctx.beginPath();
    ctx.arc(p.x, p.y, z >= 6 ? 3 : 2, 0, Math.PI * 2);
    ctx.fill();
    if (z >= 6.5) {
      ctx.fillStyle = dark ? "rgba(226,232,246,0.65)" : "rgba(20,30,50,0.7)";
      ctx.font = "10px ui-monospace, Consolas, monospace";
      ctx.fillText(a.iata, p.x + 5, p.y + 3);
      ctx.fillStyle = dot;
    }
  }

  const c = trailCoords.list;
  if (c.length >= 2) {
    for (let i = 1; i < c.length; i++) {
      const p0 = map.project(c[i - 1]);
      const p1 = map.project(c[i]);
      const t = i / c.length;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.strokeStyle = `rgba(56,189,248,${(0.08 + 0.85 * t).toFixed(3)})`;
      ctx.lineWidth = 1.3 + 1.6 * t;
      ctx.lineCap = "round";
      ctx.stroke();
    }
  }
}

/* ---- basemap switcher ---- */
function setBasemap(name) {
  if (!STYLES[name] || name === state.basemap) return;
  state.basemap = name;
  map.setStyle(STYLES[name]);
  document.querySelectorAll("#basemap button").forEach((b) =>
    b.classList.toggle("active", b.dataset.style === name)
  );
  map.once("styledata", () => setTimeout(drawOverlay, 60));
}

/* ---- historical playback ---- */

const playback = { active: false, playing: false, clock: 0, from: 0, to: 0, timer: null, lastFetch: 0 };
const histMarkers = new Map();

function wirePlayback() {
  el("pb-enter").addEventListener("click", enterPlayback);
  el("pb-exit").addEventListener("click", exitPlayback);
  el("pb-play").addEventListener("click", () => (playback.playing ? pausePlayback() : playPlayback()));
  el("pb-slider").addEventListener("input", () => {
    playback.clock = Number(el("pb-slider").value);
    pbTime();
    drawSnapshot();
  });
}

async function enterPlayback() {
  let span;
  try {
    span = await (await fetch("/api/history/span")).json();
  } catch {
    return toast("History is unavailable.");
  }
  if (!span.from || span.to - span.from < 120) {
    return toast("Not enough history yet — let the server run a while.");
  }
  playback.active = true;
  playback.from = span.from;
  playback.to = span.to;
  playback.clock = Math.max(span.from, span.to - 3600); // start ~1h before the latest
  el("pb-enter").classList.add("hidden");
  el("basemap").classList.add("hidden");
  el("playback").classList.remove("hidden");
  const s = el("pb-slider");
  s.min = span.from;
  s.max = span.to;
  s.value = playback.clock;
  closeDetail();
  for (const p of planes.values()) p.marker.remove();
  planes.clear();
  trailCoords.list = [];
  drawOverlay();
  pbTime();
  await drawSnapshot();
}

function exitPlayback() {
  pausePlayback();
  playback.active = false;
  for (const m of histMarkers.values()) m.remove();
  histMarkers.clear();
  el("playback").classList.add("hidden");
  el("basemap").classList.remove("hidden");
  el("pb-enter").classList.remove("hidden");
  render(); // rebuild live markers from the current feed
}

function playPlayback() {
  playback.playing = true;
  el("pb-play").textContent = "⏸"; // pause
  let last = performance.now();
  playback.timer = setInterval(() => {
    const now = performance.now();
    playback.clock = Math.min(playback.to, playback.clock + ((now - last) / 1000) * Number(el("pb-speed").value));
    last = now;
    el("pb-slider").value = playback.clock;
    pbTime();
    if (now - playback.lastFetch > 550) drawSnapshot();
    if (playback.clock >= playback.to) pausePlayback();
  }, 100);
}

function pausePlayback() {
  playback.playing = false;
  el("pb-play").textContent = "▶"; // play
  clearInterval(playback.timer);
  playback.timer = null;
}

function pbTime() {
  el("pb-time").textContent =
    new Date(playback.clock * 1000).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata", hour12: false,
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    }) + " IST";
}

async function drawSnapshot() {
  if (!playback.active) return;
  playback.lastFetch = performance.now();
  let snap;
  try {
    snap = await (await fetch("/api/history?at=" + Math.round(playback.clock))).json();
  } catch {
    return;
  }
  if (!playback.active) return;
  const seen = new Set();
  for (const a of snap.aircraft) {
    seen.add(a.hex);
    let m = histMarkers.get(a.hex);
    if (!m) {
      m = new maplibregl.Marker({ element: planeElement("jet"), rotationAlignment: "map" });
      m.setLngLat([a.lon, a.lat]).addTo(map);
      histMarkers.set(a.hex, m);
    }
    const elm = m.getElement();
    elm.style.color = bandColor(a.alt_ft);
    let hdg = a.track_deg;
    if (hdg == null && m._prev) {
      const dlon = a.lon - m._prev[0];
      const dlat = a.lat - m._prev[1];
      if (Math.abs(dlon) > 1e-5 || Math.abs(dlat) > 1e-5) {
        hdg = ((Math.atan2(dlon, dlat) * 180) / Math.PI + 360) % 360;
      }
    }
    m.setRotation(hdg || 0);
    m.setLngLat([a.lon, a.lat]);
    m._prev = [a.lon, a.lat];
  }
  for (const [hex, m] of histMarkers) {
    if (!seen.has(hex)) {
      m.remove();
      histMarkers.delete(hex);
    }
  }
  el("pb-count").textContent = snap.aircraft.length;
}

/* ---- live feed (runs on page load; the board and the map both consume it) ---- */

async function connectFeed() {
  try {
    const j = await (await fetch("/api/flights")).json();
    onFlights(j.flights || []);
    feedLive = true; // the REST snapshot is current; the socket only keeps it fresh
    renderBoard();
  } catch {}
  connectWS();
}

let ws, wsPing, wsDropped = false;
function connectWS() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    feedLive = true;
    setStatus("live", "ok");
    renderBoard();
    if (wsDropped) toast("Reconnected");
    wsDropped = false;
    clearInterval(wsPing);
    wsPing = setInterval(() => ws.readyState === 1 && ws.send("ping"), 25000);
  };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === "flights") onFlights(m.flights || []);
  };
  ws.onclose = () => {
    if (feedLive) toast("Connection lost — reconnecting…", 6000);
    feedLive = false;
    wsDropped = true;
    setStatus("reconnecting…", "bad");
    renderBoard();
    clearInterval(wsPing);
    setTimeout(connectWS, 3000);
  };
  ws.onerror = () => ws.close();
}
function setStatus(text, cls) {
  const s = el("c-status");
  if (s) {
    s.textContent = text;
    s.className = cls || "";
  }
}

// The airport schedule keeps the board populated even when no aircraft can be heard, so
// say so plainly instead of leaving an empty map to look like an empty sky.
const LIVE_DOWN =
  "Live aircraft positions are unavailable right now (the public ADS-B feeds are limiting " +
  "requests from this server). The board below is the airport schedule only, and it still updates.";

const LIVE_DOWN_MAP =
  "Live aircraft positions are unavailable right now (the public ADS-B feeds are limiting " +
  "requests from this server). Open Flight status for the airport schedule.";

function updateLiveNote(list) {
  const down = list.length > 0 && !list.some((f) => f.position !== false && f.lat != null);
  for (const n of document.querySelectorAll(".live-note")) {
    n.textContent = down ? (n.classList.contains("live-note-map") ? LIVE_DOWN_MAP : LIVE_DOWN) : "";
    n.classList.toggle("hidden", !down);
  }
}

function onFlights(list) {
  state.flights = list;
  feedTs = Date.now();
  updateLiveNote(list);
  rebuildAirlineFilter(list);
  renderBoard();
  render();
}

/* ---- filters ---- */
const fAirline = el("f-airline");
const fAlt = el("f-alt");
const fAltVal = el("f-alt-val");
const fSearch = el("f-search");
fAirline.addEventListener("change", render);
fSearch.addEventListener("input", render);
fAlt.addEventListener("input", () => {
  fAltVal.textContent = Number(fAlt.value).toLocaleString() + " ft";
  render();
});

function rebuildAirlineFilter(list) {
  const names = [...new Set(list.map((f) => f.airline).filter(Boolean))].sort();
  const key = names.join("|");
  if (key === state.airlineKeys) return;
  state.airlineKeys = key;
  const cur = fAirline.value;
  fAirline.innerHTML = '<option value="">All airlines</option>';
  for (const n of names) {
    const o = document.createElement("option");
    o.value = o.textContent = n;
    fAirline.appendChild(o);
  }
  fAirline.value = names.includes(cur) ? cur : "";
}

function passesFilters(f) {
  if (fAirline.value && f.airline !== fAirline.value) return false;
  if ((f.alt_ft || 0) < Number(fAlt.value)) return false;
  const q = fSearch.value.trim().toLowerCase();
  if (q) {
    const hay = [f.flight_no, f.callsign, f.registration, f.hex].join(" ").toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

/* ---- render ---- */
function render() {
  if (!map || playback.active) return; // playback drives the markers instead
  const shown = state.flights.filter(passesFilters);
  const seen = new Set();
  for (const f of shown) {
    if (f.lat == null) continue; // schedule-only board rows have no position to plot
    seen.add(f.hex);
    upsertPlane(f);
  }
  for (const [hex, p] of planes) {
    if (!seen.has(hex)) {
      p.marker.remove();
      planes.delete(hex);
    }
  }
  const cl = el("c-live");
  if (cl) cl.textContent = shown.length;
  const ca = el("c-air");
  if (ca) ca.textContent = shown.filter((f) => (f.alt_ft || 0) > 1000).length;
}

/* ---- detail panel ---- */
el("detail-close").addEventListener("click", closeDetail);

function closeDetail() {
  if (!state.selected) return;
  const prev = planes.get(state.selected);
  if (prev) prev.marker.getElement().classList.remove("sel");
  state.selected = null;
  clearInterval(state.detailTimer);
  el("detail").classList.add("hidden");
  trailCoords.list = [];
  drawOverlay();
}

async function selectFlight(hex) {
  if (state.selected && planes.get(state.selected)) {
    planes.get(state.selected).marker.getElement().classList.remove("sel");
  }
  state.selected = hex;
  const p = planes.get(hex);
  if (p) {
    p.marker.getElement().classList.add("sel");
    map.flyTo({ center: p.marker.getLngLat(), zoom: Math.max(map.getZoom(), 6.5), duration: 900 });
  }
  el("detail").classList.remove("hidden");
  await refreshDetail();
  clearInterval(state.detailTimer);
  state.detailTimer = setInterval(refreshDetail, 5000);
}

async function refreshDetail() {
  if (!state.selected) return;
  let d;
  try {
    const r = await fetch("/api/flights/" + state.selected);
    if (!r.ok) throw new Error(r.status);
    d = await r.json();
  } catch {
    el("detail-body").innerHTML = '<p class="muted">Flight no longer tracked.</p>';
    clearInterval(state.detailTimer);
    return;
  }
  const rdep = d.dep || "";
  const rarr = d.arr || "";
  const arw = '<span class="arrow">&rarr;</span>';
  const route =
    rdep && rarr ? `<span>${escHtml(rdep)}</span>${arw}<span>${escHtml(rarr)}</span>`
    : rarr ? `${arw}<span>${escHtml(rarr)}</span>`
    : rdep ? `<span>${escHtml(rdep)}</span>${arw}`
    : '<span class="unk">&mdash;</span>';
  const row = (k, v) => `<div><div class="k">${k}</div><div class="v mono">${v}</div></div>`;
  const f2 = (n, s = "") => (n == null ? "&mdash;" : escHtml(Number(n).toLocaleString()) + s);
  el("detail-body").innerHTML =
    `<div class="d-head"><span class="d-flightno">${escHtml(d.flight_no || d.callsign || d.hex)}</span></div>` +
    `<div class="d-airline">${escHtml(d.airline || "")} &middot; ${escHtml(d.type || "?")} &middot; ${escHtml(d.registration || "?")}</div>` +
    `<div class="d-route">${route}</div>` +
    `<div class="d-grid">` +
      row("Altitude", f2(d.alt_ft, " ft")) +
      row("Ground speed", f2(d.gs_kt, " kt")) +
      row("Heading", f2(d.track_deg, "&deg;")) +
      row("Vert. rate", f2(d.vs_fpm, " fpm")) +
      row("Callsign", d.callsign ? escHtml(d.callsign) : "&mdash;") +
      row("ICAO hex", escHtml(d.hex)) +
      row("Source", d.source ? escHtml(d.source) : "&mdash;") +
      row("Tracked", ago(d.first_seen)) +
    `</div>`;
  trailCoords.list = (d.track || []).map((p) => [p[2], p[1]]);
  drawOverlay();
}

/* ---- go ---- */
renderBoard();
connectFeed();
