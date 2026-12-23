# AGENTS.md — rare-birds-trmnl

Project-specific guide for coding agents working in `~/Projects/rare-birds-trmnl`.

## Repo Relationship & Git Rules
- **Standalone repo**: `tomaskom/rare-birds-trmnl` (`main`), ported from `tomaskom/esp32-ebird-epd`. Keep `esp32-ebird-epd` untouched.
- **Leave edits uncommitted** in the working tree for review in LazyVim/LazyGit unless Michelle explicitly asks to commit/push.
- **Never commit** `.env`, `data/`, or `node_modules/` (all gitignored).
- **Auto-deploy**: Pushing to `origin main` automatically deploys to Railway at `https://rarebirds.michellestuff.com` (~60s build/deploy).

## Key Technical Invariants
1. **TRMNL OG Hardware Limits**:
   - Panel is Good Display **GDEY075T7** (`800×480`, **2-bit / 4 native shades**: `#000000`, `#555555`, `#AAAAAA`, `#FFFFFF`).
   - Output PNG **must** be valid 2-bit Grayscale (`colorType = 0`, `bitDepth = 2`, encoded by `src/png2bit.js`) and **< 90,000 bytes** (currently ~16–22 KB).
   - Pure Node.js stack — do **not** introduce Chromium/Playwright or ImageMagick binary dependencies.
2. **Vector Tile Rendering (`src/mapRenderer.js`)**:
   - Resolve OpenFreeMap `.pbf` tile URLs dynamically from `https://tiles.openfreemap.org/planet` TileJSON (never hard-code a snapshot date).
   - `pbf@4` is ESM-first: import with `const PbfModule = require('pbf'); const Pbf = PbfModule.default || PbfModule;`.
   - Use `'nonzero'` polygon fill (not `'evenodd'`) for MVT polygon rings.
   - Keep separate binary masks per entity tier (`national`, `state`, `city`, `wetland`, `ocean`, `inlandWater`, `majorRoads`, `smallRoads`) so patterns have zero tile-boundary seams and zero anti-alias bleeding.
   - Highways/primary render in `#555555` with `#AAAAAA` 2-bit AA shoulders; secondary (`1.9px`) / tertiary (`1.5px`) render in `#AAAAAA` on land and `#555555` on bridges over solid water.
   - Default Santa Cruz framing & style: `lat: 36.99387, lng: -122.02153, zoom: 11.95`, `showWaterEdge: false`, `keyPosition: 'auto'`.
3. **eBird Filtering, `me-api` Lifers & Display Layout (`src/ebird.js`, `src/meApi.js`, `src/displayRenderer.js`)**:
   - Supports `sightingsMode: 'notable'` (`/v2/data/obs/geo/recent/notable`, default) and `'all'` (`/v2/data/obs/geo/recent?cat=species&sort=date`).
   - Always keep `obsValid === false` filtered out (matches original ESP32 behavior).
   - Preserve the two-pass location deduplication:
     - Pass A (`<= 24px` screen-space): strip species from non-hotspots that already appear at nearby hotspots; drop the non-hotspot pin *only* if zero unique species remain.
     - Pass B (`<= 12px` overlapping dots): strip shared species from the secondary overlapping pin (preferring hotspots / richer / more recent pins), preserving unique species.
   - When >19 species exist, cap plotted map pins/labels (and Auto key avoidance) to the 19 species listed in the Species Key while keeping `+ N more species` in the key footer.
   - Optional `me-api` life list integration (`ME_API_URL` + `ME_API_TOKEN`, per-profile `showLifers` default `true`): species *not* on Michelle's life list render with crisp 5-point vector stars in the Species Key and white-haloed star markers on the map.
   - Multi-bird locations render as one dot/star + grouped label (`A,C,D / H,I`), avoiding UI boxes, other labels, and other dots.
   - Text on white UI boxes (species key, scale bar, status bar) uses **A2** dark-ink 2-bit AA (`< 115` → `#000`, `115–185` → `#555`, `185–230` → `#AAA`) with bundled `assets/fonts/NotoSans-{Regular,Bold}.ttf`.
4. **Frontend UI (`public/`)**:
   - Zero build step (vanilla HTML/CSS/JS + Leaflet CDN).
   - Framing picker uses a synced DOM `#windowSelector` overlay (directly draggable body + 4 corner resize handles) over a `zoomSnap: 0` Leaflet reference map, plus a full-width fine Zoom row (`0.01`-step slider, `±0.05`/`±0.01` buttons, exact number input).
   - Never add `image-rendering: pixelated` on `.trmnl-screen img` (nearest-neighbor downscaling drops 1px text rows in narrow browser windows).
   - Keep `@media (max-width: 1160px)` *after* `.panel` in `public/styles.css` so `.panel.controls-panel, .panel.preview-panel { display: contents; }` puts `#section-preview` directly under `#section-location`.
   - Bump `?v=N` on `/styles.css` in `public/index.html` when making CSS layout tweaks so browsers pick them up without hard refresh.
5. **TRMNL Cloud vs. BYOS**:
   - TRMNL Cloud Redirect plugin uses `GET /api/trmnl/redirect/:profileId` (passes `refresh_rate` from the saved profile; overnight Sleep Mode lives in `usetrmnl.com`).
   - BYOS uses `GET /api/setup`, `GET /api/display`, `POST /api/log` (honors profile `bedtimeStart` / `bedtimeEnd`).

## Commands
- `npm run dev` — local dev server with `--watch` auto-reload (`http://localhost:3000`)
- `npm test` — runs `node --test test/*.test.js` (18 tests; always run before finishing edits)
