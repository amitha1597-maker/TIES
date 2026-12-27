# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A clickable MVP prototype of **TIES** (Tactical Intelligence Explainability System), built from a course product spec. A tactical commander picks a start and target on a map, gets two route alternatives with a risk trade-off matrix and an explainability card per threat, picks a route, and sends one-tap field feedback that updates indicator weights.

**All intelligence is mock data.** There are two areas (the "גזרה" selector above the map). The default is central Khan Younis: only its street and building layout is real, generated from OpenStreetMap (ODbL, keep the attribution under the map). The second is a schematic, invented grid (no real place, no coordinates). The unit, sources, threats and scenario ("חומת אש") are fictional in both areas, and the footer says so. Keep the tactical detail at the level of the spec, and don't add real intelligence or further real places without agreeing on it first.

The frontend lives in `index.html` (plus the generated map data `data/khan-younis.js`, loaded with a plain `<script src>` so `file://` still works): inline `<style>` and `<script>`, no build step, no package manager, no tests, and no external libraries or fonts, so it also works offline. `backend/` is a small Node + PostgreSQL API for field reports (see below). The page is `lang="he" dir="rtl"`. Keep copy in Hebrew and use the Hebrew geresh/gershayim characters (`א׳`, `קמ״ן`) rather than ASCII quotes, which also keeps JS strings safe.

**Note:** the parent folder's `CLAUDE.md` and `אתר דמה/CLAUDE.md` describe other sites. Their content rules and subagents don't apply here.

## Preview

Python is the Windows Store stub and Node isn't installed. Use the parent folder's server (it serves subfolders):

```
powershell -NoProfile -ExecutionPolicy Bypass -File ..\serve.ps1 -Port 8765
```

Then open http://localhost:8765/TIES/index.html. Opening `index.html` directly also works, since there are no fetches.

## Repository and deploy

This folder is its own git repo (the parent folders aren't), pushed to the **public** GitHub repo `amitha1597-maker/TIES` on branch `main`. GitHub Pages serves `main` from the repo root at https://amitha1597-maker.github.io/TIES/, so every push to `main` goes live within a minute or two. Because the repo and site are public, everything committed here must stay mock data. `README.md` is the public Hebrew description: keep it in sync when features change.

## How `index.html` is organized

- **Data (top of `<script>`) is the source of truth:** `KINDS` (edge type → speed in m/min and exposure factor), the grid built from `COLS`/`ROWS` into `nodes` and `edges` (ids `h{row}{col}` horizontal, `v{row}{col}` vertical; row 0 = courtyards and the jump house `h02`, row 1 = main street, row 2 = southern alley), `windows` (dominant windows on the main street), `THREATS`, `PRIORS` (Beta(a,b) per indicator type), `FEED` (raw items for the ingestion step), `FB` (feedback buttons).
- **Areas:** the engine and renderer read the live globals (`nodes`, `edges`, `E`, `windows`, `THREATS`, `FEED`, `PLACES`, `MPX`, `JUMP`). `applyArea(id)` swaps their contents in place from `SCHEM` (snapshot of the schematic data above) or `KHAN`. `T` holds the threats of both areas (`indexThreats()`), so reports from either area resolve. `buildKhan()` turns the OSM roads in `data/khan-younis.js` into a graph (a node wherever roads meet; each edge keeps its real shape in `pts`; highway class → `KINDS` via `ROAD_KIND`; largest connected part only) and adds a mock jump-house edge `kjump`. `finishKhan()` places the Khan Younis threats on the default routes A and B, plus windows, a reworded intel feed and junction names. Khan Younis threats have ids `k_*` and a `type` equal to a schematic id, so the special rules use `ty(t)` (never `t.id`). Routes are drawn with `routePts()`. The area is remembered in `localStorage` (`ties-area-v2`; Khan Younis when nothing is stored – v1 was dropped because it always held an automatically saved "schem"). The database scenario (`loadScenario()`) only replaces the schematic area. With the defaults, Khan Younis also recommends A (main street, 4 barrels) and flips to B with 0 barrels and clearing.
- **Engine:** `dijkstra()` (walks the adjacency list `ADJ`; call `buildAdj()` whenever `edges` changes) gives route A (min time) and route B (time + 0.05·exposure, with a penalty on A's edges so it's distinct). `evalRoute()` computes length, time and threats; a threat applies if any of its `edges` is on the route. Threat risk = `sev × prob × conf`, route risk = `1 − Π(1 − risk)`, and the recommendation is the lower `risk + 0.01·time`. `probOf()` holds the special cases: sniper probability is combined over the route's windows, with the top `S.barrels` covered (`COVER_FACTOR`); the blue-barrel probability is the live Bayesian weight; engineering clearing cuts the door charge ×0.1 and adds 12 minutes.
- **Scenario tuning:** with the defaults (4 barrels, no clearing) TIES recommends route A (main street with cover), as in the spec's scenario. Dropping barrels to 0 and turning on clearing flips it to B. Keep that behavior if you retune numbers.
- **State:** `S` is session state (step, routes, selection). `P` is persisted in `localStorage` (`ties-state-v1`, wrapped in try/catch): online flag, sync queue, reports, indicator weights, KPI samples.
- **Simple UI for extreme conditions:** the users are under stress, so every step leads with the bottom line and one big primary action (`.bluf`, `.btn.big`), and secondary detail goes into folded sections built with `det(key,title,body)`. Their open state lives in `S.open` (set by a `toggle` listener), so re-renders keep them open. Step 4 shows one card per route (recommended first): name, big time/length/risk, one plain sentence from `routeSentence()` (way, time, main threat and what handles it), and that route's own choose button. The detailed reasons (`rec`), the comparison table (`cmp`) and the per-threat cards (`why`) are folded; a tap on a map threat opens `why`. The step heading starts with a screen-reader-only "שלב N מתוך 5" (`sh(n)`), and `#stepnow` shows it visually above a thin progress bar. The panel comes before the map in the DOM (action first on a phone), and CSS keeps the map on the right on wide screens. Keep new UI to this pattern: no new always-visible text unless the commander needs it to decide.
- **Rendering:** `render()` redraws the top bar plus the current view: `renderStepper`/`renderPanel` (`step1`…`step5`)/`renderMap` for the mission, `renderDebrief`, `renderMetrics`. All buttons use `data-act` and one delegated click handler.
- **Walk simulation (step 5):** choosing a route calls `startWalk()`, which samples footprint positions along the drawn route line (`walkSteps()`, alternating left/right `FOOT` shapes) and animates them over 1 s per estimated minute (4–12 s). `renderMap()` replaces the whole SVG on every `render()`, so it leaves an empty `<g id="walk">` and calls `drawWalk()`, and the `requestAnimationFrame` loop also redraws it from `S.walk.t0` every frame. A re-render mid-walk therefore doesn't reset the animation. `stopWalk()` runs on restart. Under reduced motion the full trail shows at once.
- **Offline / Delta sync:** the top-bar toggle simulates link loss. Offline reports go to `P.queue`; `flush()` sends the queue to the backend and builds the delta JSON shown in the metrics tab.
- **Layout:** tokens on `:root`, breakpoints `900px` (single column, map not sticky) and `560px` (phone). Check there's no page-level horizontal scroll at 375px. Motion is disabled under `prefers-reduced-motion`.

## Backend

`backend/server.js` serves `GET`/`POST /api/reports` and `GET /health`. On Railway (project `TIES`) the `backend` service uses root directory `/backend` and gets `DATABASE_URL` from the `Postgres` service; the static frontend is a second service from the repo root. Both deploy from `main`. The API is public and unauthenticated: mock data only, and validate every field. Allowed statuses in the server must match `FB` in `index.html`. There are two Railway environments: `production` deploys from `main` and `dev` (https://ties-dev.up.railway.app) deploys from `DEV`, each with its own database. The `API` constant picks the production backend only on the live hostnames; everywhere else, including a local file, it uses dev. A new live hostname must be added there. A report stays in `P.queue` until the server accepts it; demo reports are never sent.

`GET /api/scenario` serves the map edges, windows, indicators, threats and intel items from the scenario tables when they exist (Neon branch `dev`), and 404 otherwise. The frontend then replaces its built-in data in place; the built-in data stays the offline fallback, so a change to the scenario must be made in both places. Node coordinates still come from `index.html`.
