# Rare Birds · TRMNL OG

A self-hosted Node.js map renderer, eBird rare-sightings backend, and interactive web configurator porting [esp32-ebird-epd](https://github.com/tomaskom/esp32-ebird-epd) to the **TRMNL OG** 7.5" e-paper display (`800×480`, native 2-bit / 4-shade grayscale on firmware `v1.6.0+`).

**Live deployment**: `https://rarebirds.michellestuff.com` (hosted on Railway from `tomaskom/rare-birds-trmnl`)

---

## Features

### 1. Dynamic 4-Shade E-Ink Base Map (Global, Zero Map API Keys)
Renders live **OpenFreeMap** vector tiles (resolved dynamically via TileJSON, cached in memory & disk) into a crisp, undithered 4-shade grayscale palette using separate pixel-exact binary masks (zero tile seams, zero headless browser, zero ImageMagick):

| Entity | Default 2-Bit Treatment | Configurable Options |
|---|---|---|
| **Bird markers, labels, title, key, scale & status** | **Pure Black (`#000000`)** with crisp white halos & A2 4-shade dark-ink text AA (`<115` black, `115–185` dark grey, `185–230` light grey) | Species Key Corner (`Auto`, `Top Right`, `Bottom Left`, `Bottom Right`) |
| **Developed / Urban Land** | **Solid White (`#FFFFFF`)** | — |
| **Water** *(Ocean, Bays, Lakes, Lagoons, Rivers)* | **Solid Light Grey (`#AAAAAA`)** | `Solid`, `Wave Dashes`, `Dot Stipple`, `Outline Only` + optional dark-grey coastline toggle (off by default) |
| **City / County Parks & Reserves** | **Fine Hatch (`/`)** in `#AAAAAA` | `Fine Hatch`, `Wide Hatch`, `Cross-Hatch`, `Dot Stipple`, `Solid`, `Hidden` |
| **State Parks & State Beaches** | **Wide Hatch (`\`)** in `#AAAAAA` | Same 6 styles |
| **National Parks / Monuments / Forests** | **Cross-Hatch** in `#AAAAAA` | Same 6 styles |
| **Wetlands & Marshes** | **Dot Stipple** in `#AAAAAA` | Same 6 styles |
| **Highways & Primary Arterials** | **Dark Grey (`#555555`)** with 2-bit `#AAAAAA` anti-aliased shoulders (ramps/tunnels omitted) | Road Detail: `Minimal`, `Standard` (default), `Detailed` |
| **Secondary / Tertiary Arterials** | **Light Grey (`#AAAAAA`)** (`1.9px` / `1.5px`; steps to `#555555` on bridges over solid water) | Follows Road Detail |

- **Native TRMNL OG 2-Bit PNG**: Pure-JS RFC-compliant PNG encoder (`colorType=0, bitDepth=2`), typically **16–22 KB** (well under TRMNL OG's 90,000-byte limit).

### 2. Smart eBird Sighting Filtering & Label Layout
- Queries eBird v2 `/v2/data/obs/geo/recent/notable` on demand (cached 15 min via `EBIRD_CACHE_TTL_SEC=900`, with stale-cache fallback) and filters out unconfirmed (`obsValid === false`) reports.
- **Zoom-dependent hotspot deduplication**:
  - Groups observations by location.
  - When a non-hotspot is within **24px** (screen-space, scaling automatically with zoom) of nearby hotspot(s), strips *only* species already present at those hotspots and drops the non-hotspot pin only if zero unique species remain.
  - When any two surviving pins have physically overlapping dots (**<= 12px**), prefers hotspots / richer / more recent pins and strips shared species from the secondary pin (keeping unique species intact).
- **Grouped multi-bird pins**: Locations with multiple rare species render as one dot + one compact grouped label (e.g., `A,C,D / H,I`) with collision avoidance against UI boxes, other labels, and other dots.
- **Auto Species Key corner**: Defaults to `Auto`, picking the corner (`Top Right`, `Bottom Left`, `Bottom Right`) covering the fewest birds.

### 3. Interactive Web Configurator & Live Preview
- Search any city, park, national monument, forest, or refuge (e.g. `Pinnacles Nat'l Monument`, `Los Padres NF`, `Point Reyes National Seashore`) via combined **Nominatim + Photon** geocoding with abbreviation expansion and automatic bounding-box zoom framing.
- Pan/click the Leaflet finder map (exact `800×480` dashed framing overlay) + Zoom slider + live 2-bit TRMNL OG preview (sits directly under the map picker on narrow screens `<= 1160px`) + unsaved-changes highlight (`Save Profile •`).
- Multi-profile persistence (`DATA_DIR/profiles.json`) with per-profile eBird API key override (never echoed back in cleartext).

### 4. TRMNL Cloud, Self-Hosted BYOS, & Stateless Endpoints
- **TRMNL Cloud Redirect plugin** *(recommended)*: `GET /api/trmnl/redirect/:profileId`
- **TRMNL Cloud Alias plugin**: `GET /api/render/:profileId.png`
- **TRMNL Cloud Polling JSON**: `GET /api/trmnl/plugin/:profileId`
- **Self-Hosted BYOS**: `GET /api/setup`, `GET /api/display`, `POST /api/log` (with overnight bedtime sleep scheduling + connected-device telemetry table)
- **Stateless (zero DB/volume)**: `GET /api/render.png?lat=...&lng=...` and `GET /api/trmnl/redirect?lat=...&lng=...`

---

## Quick Start (Local Development)

```bash
cp .env.example .env
# Add your free eBird API key from https://ebird.org/api/keygen to .env
npm install
npm run dev      # auto-restarts on file edits via node --watch
```

Open `http://localhost:3000`. Run tests with:

```bash
npm test
```

---

## Architecture / File Map

```text
rare-birds-trmnl/
├── assets/fonts/          Bundled NotoSans-Regular.ttf & NotoSans-Bold.ttf
├── public/
│   ├── index.html         Self-hosted configurator UI
│   ├── styles.css         Responsive layout (2-col desktop, preview-under-map <=1160px)
│   └── app.js             Leaflet picker, geocode search, profile CRUD, live 2-bit preview
├── src/
│   ├── geo.js             Web Mercator projection, 800x480 viewport & slippy tile math
│   ├── png2bit.js         Pure-JS 2-bit grayscale PNG encoder (colorType=0, bitDepth=2)
│   ├── mapRenderer.js     OpenFreeMap TileJSON/PBF loader, tiered park/wetland/water/road masks
│   ├── ebird.js           eBird v2 notable client, cache, hotspot & overlapping-dot dedupe
│   ├── displayRenderer.js 800x480 compositor (title, auto key corner, grouped labels, A2 ink AA)
│   ├── renderPipeline.js  Query parsing, BYOS bedtime sleep math, end-to-end render pipeline
│   ├── store.js           Atomic JSON store for profiles & BYOS devices (DATA_DIR)
│   └── server.js          Express routes (TRMNL Cloud, BYOS, stateless, geocode, CRUD)
├── test/app.test.js       14 unit & integration tests (node:test)
├── railway.toml           Railway Nixpacks config & /health check
└── .env.example           Environment variable template
```

---

## Deployment & TRMNL OG Operations

### Railway + Custom Domain (GoDaddy)
1. **GitHub auto-deploy**: Connected to `tomaskom/rare-birds-trmnl` (`main`). Every `git push origin main` triggers a ~60s redeploy.
2. **Environment Variables** (*Railway → Variables*):
   - `EBIRD_API_KEY` — server-wide eBird v2 key
   - `DATA_DIR=/data` — paired with a Railway Volume mounted at `/data` (persists `profiles.json`, `devices.json`, and `tile-cache/`)
   - Do **not** hard-code `PORT`; Railway injects `PORT` (e.g. `8080`) matching the Networking target port.
3. **Custom Domain (`rarebirds.michellestuff.com`)**:
   - GoDaddy DNS needs the `CNAME` (`Name: rarebirds`, `Value: <railway-target>` — **no trailing dot!**) and Railway's `_railway-verify.rarebirds` `TXT` record.

### TRMNL OG Connection & Refresh Timing
- **TRMNL Cloud (Redirect plugin)**:
  - Point TRMNL's built-in **Redirect** plugin to `https://rarebirds.michellestuff.com/api/trmnl/redirect/santa-cruz` (requires TRMNL OG firmware **v1.6.0+** in 2-bit / 4-gray mode).
  - **Refresh Cadence** in our web UI controls the `refresh_rate` (seconds) returned in the Redirect JSON—remember to click **Save Profile** after changing it!
  - Set overnight **Sleep Mode** in `usetrmnl.com` → Device Settings (our UI's *BYOS Bedtime* fields only apply to BYOS mode).
  - Short-press the back button on the TRMNL OG anytime to trigger an immediate live refresh.
- **Self-Hosted BYOS (Optional)**:
  - Hold the back button on the TRMNL OG for 5–7s → join the `TRMNL` Wi-Fi network (`http://192.168.4.1`) → enter 2.4 GHz Wi-Fi credentials and set **Advanced → Custom Server** to `https://rarebirds.michellestuff.com`.

---

## Ideas for Future Additions

- **Battery & Wi-Fi indicator on the bottom bar**: Pull `percent_charged` / `wifi_strength` from `GET https://usetrmnl.com/api/devices` (via optional `TRMNL_API_KEY` env var in TRMNL Cloud mode) or automatically from request headers in BYOS mode.
- **BYOS multi-screen playlists**: Extend `devices.json` so a BYOS TRMNL OG can cycle across multiple Rare Birds profiles and/or external 800×480 PNG URLs (e.g., `sportball` or Home Assistant snapshots).
- **Custom patterns / water contrast presets**: Add additional hatch densities or a dark-grey stipple preset if desired for desert/inland regions.
