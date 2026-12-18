'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { createCanvas } = require('@napi-rs/canvas');
const { VectorTile } = require('@mapbox/vector-tile');
const PbfModule = require('pbf');
const Pbf = PbfModule.default || PbfModule;
const {
  DISPLAY_WIDTH,
  DISPLAY_HEIGHT,
  tileBoundsMercator,
  getTilesForViewport,
} = require('./geo');

const TILEJSON_URL = process.env.OPENFREEMAP_TILEJSON_URL || 'https://tiles.openfreemap.org/planet';
const USER_AGENT = 'rare-birds-trmnl/1.0 (+https://github.com/tomaskom/rare-birds-trmnl)';

const VALID_FILL_STYLES = new Set([
  'none',
  'hatch',
  'hatch-wide',
  'crosshatch',
  'stipple',
  'solid',
]);

const VALID_WATER_STYLES = new Set([
  'solid',
  'waves',
  'stipple',
  'none',
]);

// OpenMapTiles / OpenFreeMap classifications
const CITY_LANDCOVER_SUBCLASSES = new Set([
  'park',
  'golf_course',
  'recreation_ground',
  'garden',
]);

const CITY_LANDUSE_CLASSES = new Set([
  'park',
  'cemetery',
  'recreation_ground',
  'golf_course',
  'playground',
  'stadium',
  'pitch',
  'village_green',
  'allotments',
  'nature_reserve',
]);

const EXCLUDED_PARK_CLASSES = new Set(['marine']);

const ROAD_CLASSES_BY_DETAIL = {
  minimal: new Set(['motorway', 'trunk', 'primary']),
  standard: new Set(['motorway', 'trunk', 'primary', 'secondary']),
  detailed: new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']),
};

const MAJOR_ROAD_SPECS = {
  motorway: { width: 3.2, color: '#555555', scale: true },
  trunk: { width: 2.6, color: '#555555', scale: true },
  primary: { width: 1.9, color: '#555555', scale: true },
};

const SMALL_ROAD_SPECS = {
  secondary: { width: 1.9, color: '#000000' },
  tertiary: { width: 1.5, color: '#000000' },
};

let cachedTileTemplate = null;
let cachedTileTemplateExpiry = 0;

const tileMemoryCache = new Map();
const MAX_TILE_MEMORY_CACHE = 250;

const baseMapCache = new Map();
const MAX_BASEMAP_CACHE = 80;

function getCacheDir() {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  const dir = path.join(dataDir, 'tile-cache');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function resolveTileTemplate(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedTileTemplate && now < cachedTileTemplateExpiry) {
    return cachedTileTemplate;
  }

  const res = await fetch(TILEJSON_URL, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch OpenFreeMap TileJSON (${res.status})`);
  }
  const json = await res.json();
  if (!json.tiles || !json.tiles.length) {
    throw new Error('OpenFreeMap TileJSON did not contain a tiles array');
  }
  cachedTileTemplate = json.tiles[0];
  cachedTileTemplateExpiry = now + 6 * 60 * 60 * 1000;
  return cachedTileTemplate;
}

function maybeGunzip(buf) {
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return zlib.gunzipSync(buf);
  }
  return buf;
}

function setTileMemoryCache(key, buffer, expiresAt) {
  if (tileMemoryCache.size >= MAX_TILE_MEMORY_CACHE) {
    const oldestKey = tileMemoryCache.keys().next().value;
    tileMemoryCache.delete(oldestKey);
  }
  tileMemoryCache.set(key, { buffer, expiresAt });
}

async function fetchVectorTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  const ttlMs = Number(process.env.TILE_CACHE_TTL_SEC || 86400) * 1000;

  const mem = tileMemoryCache.get(key);
  if (mem && Date.now() < mem.expiresAt) {
    return mem.buffer;
  }

  let diskPath = null;
  try {
    const cacheDir = getCacheDir();
    diskPath = path.join(cacheDir, `${z}_${x}_${y}.pbf`);
    if (fs.existsSync(diskPath)) {
      const stat = fs.statSync(diskPath);
      if (Date.now() - stat.mtimeMs < ttlMs) {
        const buf = fs.readFileSync(diskPath);
        setTileMemoryCache(key, buf, Date.now() + ttlMs);
        return buf;
      }
    }
  } catch {
    // Ignore disk cache errors
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const template = await resolveTileTemplate(attempt > 0);
    const url = template
      .replace('{z}', String(z))
      .replace('{x}', String(x))
      .replace('{y}', String(y));

    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(12000),
    });

    if (res.status === 204) {
      const empty = Buffer.alloc(0);
      setTileMemoryCache(key, empty, Date.now() + ttlMs);
      return empty;
    }

    if ((res.status === 404 || res.status === 410) && attempt === 0) {
      continue;
    }

    if (!res.ok) {
      throw new Error(`Tile fetch failed for ${key} (${res.status})`);
    }

    const arrayBuf = await res.arrayBuffer();
    const rawBuf = maybeGunzip(Buffer.from(arrayBuf));

    setTileMemoryCache(key, rawBuf, Date.now() + ttlMs);
    if (diskPath) {
      try {
        fs.writeFileSync(diskPath, rawBuf);
      } catch {
        // Ignore disk write errors
      }
    }
    return rawBuf;
  }

  throw new Error(`Tile fetch failed for ${key}`);
}

/**
 * Classify an OpenFreeMap `park` layer feature into one of:
 *   'national' | 'state' | 'city' | null (excluded)
 * Uses both `class` and `name` because OSM often tags US State Parks under
 * `boundary=national_park` or `class=conservation`.
 */
function classifyParkFeature(props = {}) {
  const cls = String(props.class || '').toLowerCase();
  const name = String(props.name || props.name_en || '');

  if (EXCLUDED_PARK_CLASSES.has(cls)) return null;

  // Explicit National indicators first
  if (
    /\bnational\s+(park|monument|forest|seashore|lakeshore|recreation|wildlife|preserve|memorial|historic|river|scenic)\b/i.test(name) ||
    cls === 'national_monument' ||
    cls === 'national_forest'
  ) {
    return 'national';
  }

  // Explicit State indicators (beats OSM's generic national_park/conservation class)
  if (
    /\bstate\s+(park|beach|historic|recreation|reserve|forest|wildlife|natural|lands|marine)\b/i.test(name) ||
    cls === 'state_park' ||
    cls === 'state beach'
  ) {
    return 'state';
  }

  // Remaining true national parks (e.g. non-US or unnamed national_park)
  if (cls === 'national_park') {
    return 'national';
  }

  // Conservation lands without County/City in the name default to state-tier
  if (cls === 'conservation' && !/\b(county|city|municipal|regional|community)\b/i.test(name)) {
    return 'state';
  }

  return 'city';
}

function drawPolygonRings(ctx, rings, mapX, mapY) {
  ctx.beginPath();
  for (const ring of rings) {
    if (!ring.length) continue;
    ctx.moveTo(mapX(ring[0].x), mapY(ring[0].y));
    for (let i = 1; i < ring.length; i++) {
      ctx.lineTo(mapX(ring[i].x), mapY(ring[i].y));
    }
    ctx.closePath();
  }
  ctx.fill('nonzero');
}

function drawLineStrings(ctx, lines, mapX, mapY) {
  ctx.beginPath();
  for (const line of lines) {
    if (line.length < 2) continue;
    ctx.moveTo(mapX(line[0].x), mapY(line[0].y));
    for (let i = 1; i < line.length; i++) {
      ctx.lineTo(mapX(line[i].x), mapY(line[i].y));
    }
  }
  ctx.stroke();
}

function createMaskCanvas(width, height) {
  const c = createCanvas(width, height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#000000';
  ctx.strokeStyle = '#000000';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  return { canvas: c, ctx };
}

function extractBinaryMask(ctx, width, height, threshold = 140) {
  const data = ctx.getImageData(0, 0, width, height).data;
  const mask = new Uint8Array(width * height);
  for (let p = 0; p < width * height; p++) {
    mask[p] = data[p * 4] < threshold ? 1 : 0;
  }
  return mask;
}

/**
 * Pixel-exact, tile-seam-free 2-bit pattern evaluator for parks & wetlands.
 * Uses only Light Grey (170) and White (255) so Dark Grey roads & Black birds
 * stay effortlessly legible on top.
 */
function evalFillPattern(x, y, style) {
  switch (style) {
    case 'solid':
      return 170;
    case 'hatch':
      // Crisp 45-degree "/" lines every 4px
      return ((x + y) % 4 === 0) ? 170 : 255;
    case 'hatch-wide':
      // Airy 135-degree "\" lines every 6px (distinguishes state parks cleanly)
      return (((x - y) % 6 + 6) % 6 === 0) ? 170 : 255;
    case 'crosshatch': {
      // Subtle open cross-hatch every 6px (distinguishes national parks/monuments)
      const d1 = (x + y) % 6 === 0;
      const d2 = (((x - y) % 6 + 6) % 6) === 0;
      return (d1 || d2) ? 170 : 255;
    }
    case 'stipple': {
      // Clean staggered 2x2 dot stipple on an 8x8 half-drop grid (great for wetlands!)
      const gx = x & 7;
      const gy = y & 7;
      const dotA = gx < 2 && gy < 2;
      const dotB = gx >= 4 && gx < 6 && gy >= 4 && gy < 6;
      return (dotA || dotB) ? 170 : 255;
    }
    default:
      return 255;
  }
}

function evalWaterPattern(x, y, style) {
  switch (style) {
    case 'solid':
      return 170;
    case 'waves': {
      // Subtle horizontal dashed water lines in light grey on white
      const row = y % 4;
      if (row !== 0) return 255;
      const offset = ((y >> 2) & 1) ? 4 : 0;
      return ((x + offset) & 7) < 5 ? 170 : 255;
    }
    case 'stipple':
      return evalFillPattern(x, y, 'stipple');
    default:
      return 255;
  }
}

function normalizeStyle(val, validSet, fallback) {
  return validSet.has(val) ? val : fallback;
}

/**
 * Render an 800x480 4-shade base map with per-entity configurable shading:
 *   - styleCityParks:     'hatch' (default) | 'hatch-wide' | 'crosshatch' | 'stipple' | 'solid' | 'none'
 *   - styleStateParks:    'hatch-wide' (default) | ...
 *   - styleNationalParks: 'crosshatch' (default) | ...
 *   - styleWetlands:      'stipple' (default) | ...
 *   - styleWater:         'solid' (default) | 'waves' | 'stipple' | 'none'
 *   - roadDetail:         'minimal' | 'standard' (default) | 'detailed'
 *   - showWaterEdge:      true (default)
 */
async function renderBaseMap(viewport, options = {}) {
  const roadDetail = ROAD_CLASSES_BY_DETAIL[options.roadDetail] ? options.roadDetail : 'standard';
  const showWaterEdge = Boolean(options.showWaterEdge);

  // Backward compatibility with legacy showParks=false boolean
  const parksDisabled = options.showParks === false;
  const styleCityParks = parksDisabled
    ? 'none'
    : normalizeStyle(options.styleCityParks, VALID_FILL_STYLES, 'hatch');
  const styleStateParks = parksDisabled
    ? 'none'
    : normalizeStyle(options.styleStateParks, VALID_FILL_STYLES, 'hatch-wide');
  const styleNationalParks = parksDisabled
    ? 'none'
    : normalizeStyle(options.styleNationalParks, VALID_FILL_STYLES, 'crosshatch');
  const styleWetlands = parksDisabled
    ? 'none'
    : normalizeStyle(options.styleWetlands, VALID_FILL_STYLES, 'stipple');
  const styleWater = normalizeStyle(options.styleWater, VALID_WATER_STYLES, 'solid');

  const cacheKey = crypto
    .createHash('sha1')
    .update(
      JSON.stringify({
        lat: Number(viewport.lat.toFixed(5)),
        lng: Number(viewport.lng.toFixed(5)),
        zoom: Number(viewport.zoom.toFixed(3)),
        w: viewport.width,
        h: viewport.height,
        roadDetail,
        showWaterEdge,
        styleCityParks,
        styleStateParks,
        styleNationalParks,
        styleWetlands,
        styleWater,
      })
    )
    .digest('hex');

  const cached = baseMapCache.get(cacheKey);
  if (cached) {
    return { rgba: cached, cacheKey };
  }

  const width = viewport.width || DISPLAY_WIDTH;
  const height = viewport.height || DISPLAY_HEIGHT;
  const tileZoom = Math.min(14, Math.max(8, Math.round(viewport.zoom)));
  const tileCoords = getTilesForViewport(viewport, tileZoom);

  const fetchedTiles = await Promise.all(
    tileCoords.map(async (tc) => {
      const buf = await fetchVectorTile(tc.z, tc.x, tc.y);
      const vt = buf.length > 0 ? new VectorTile(new Pbf(buf)) : null;
      const bounds = tileBoundsMercator(tc.z, tc.unwrappedX, tc.y);
      return { tc, vt, bounds };
    })
  );

  const preparedTiles = fetchedTiles.map(({ tc, vt, bounds }) => {
    const pxLeft = ((bounds.xMin - viewport.xMin) / (viewport.xMax - viewport.xMin)) * width;
    const pxRight = ((bounds.xMax - viewport.xMin) / (viewport.xMax - viewport.xMin)) * width;
    const pxTop = ((viewport.yMax - bounds.yMax) / (viewport.yMax - viewport.yMin)) * height;
    const pxBottom = ((viewport.yMax - bounds.yMin) / (viewport.yMax - viewport.yMin)) * height;
    const pxW = pxRight - pxLeft;
    const pxH = pxBottom - pxTop;
    return { tc, vt, pxLeft, pxTop, pxW, pxH };
  });

  // Separate crisp masks per entity tier
  const cityParksM = styleCityParks !== 'none' ? createMaskCanvas(width, height) : null;
  const stateParksM = styleStateParks !== 'none' ? createMaskCanvas(width, height) : null;
  const nationalParksM = styleNationalParks !== 'none' ? createMaskCanvas(width, height) : null;
  const wetlandsM = styleWetlands !== 'none' ? createMaskCanvas(width, height) : null;
  const oceanM = createMaskCanvas(width, height);
  const inlandWaterM = createMaskCanvas(width, height);
  const majorRoadsM = createMaskCanvas(width, height);
  const smallRoadsM = createMaskCanvas(width, height);

  const allowedRoads = ROAD_CLASSES_BY_DETAIL[roadDetail];
  const roadScale = Math.max(0.8, Math.min(1.18, 0.88 + (viewport.zoom - 11.5) * 0.09));

  // PASS 1: Parks (National, State, City/County) & Wetlands
  const anyParkOrWetland = cityParksM || stateParksM || nationalParksM || wetlandsM;
  if (anyParkOrWetland) {
    for (const { vt, pxLeft, pxTop, pxW, pxH } of preparedTiles) {
      if (!vt) continue;

      const clipX = Math.floor(pxLeft);
      const clipY = Math.floor(pxTop);
      const clipW = Math.ceil(pxLeft + pxW) - clipX;
      const clipH = Math.ceil(pxTop + pxH) - clipY;

      const masksToClip = [cityParksM, stateParksM, nationalParksM, wetlandsM].filter(Boolean);
      for (const m of masksToClip) {
        m.ctx.save();
        m.ctx.beginPath();
        m.ctx.rect(clipX, clipY, clipW, clipH);
        m.ctx.clip();
      }

      // landcover -> city parks & wetlands
      if (vt.layers.landcover) {
        const layer = vt.layers.landcover;
        const ext = layer.extent || 4096;
        const mapX = (x) => pxLeft + (x / ext) * pxW;
        const mapY = (y) => pxTop + (y / ext) * pxH;

        for (let i = 0; i < layer.length; i++) {
          const feature = layer.feature(i);
          if (feature.type !== 3) continue;
          const p = feature.properties;
          if (wetlandsM && (p.class === 'wetland' || p.subclass === 'wetland')) {
            drawPolygonRings(wetlandsM.ctx, feature.loadGeometry(), mapX, mapY);
          } else if (cityParksM && CITY_LANDCOVER_SUBCLASSES.has(p.subclass)) {
            drawPolygonRings(cityParksM.ctx, feature.loadGeometry(), mapX, mapY);
          }
        }
      }

      // landuse -> city/local parks, cemeteries, recreation grounds
      if (cityParksM && vt.layers.landuse) {
        const layer = vt.layers.landuse;
        const ext = layer.extent || 4096;
        const mapX = (x) => pxLeft + (x / ext) * pxW;
        const mapY = (y) => pxTop + (y / ext) * pxH;

        for (let i = 0; i < layer.length; i++) {
          const feature = layer.feature(i);
          if (feature.type !== 3) continue;
          if (!CITY_LANDUSE_CLASSES.has(feature.properties.class)) continue;
          drawPolygonRings(cityParksM.ctx, feature.loadGeometry(), mapX, mapY);
        }
      }

      // park -> classified into national / state / city
      if (vt.layers.park) {
        const layer = vt.layers.park;
        const ext = layer.extent || 4096;
        const mapX = (x) => pxLeft + (x / ext) * pxW;
        const mapY = (y) => pxTop + (y / ext) * pxH;

        for (let i = 0; i < layer.length; i++) {
          const feature = layer.feature(i);
          if (feature.type !== 3) continue;
          const tier = classifyParkFeature(feature.properties);
          if (tier === 'national' && nationalParksM) {
            drawPolygonRings(nationalParksM.ctx, feature.loadGeometry(), mapX, mapY);
          } else if (tier === 'state' && stateParksM) {
            drawPolygonRings(stateParksM.ctx, feature.loadGeometry(), mapX, mapY);
          } else if (tier === 'city' && cityParksM) {
            drawPolygonRings(cityParksM.ctx, feature.loadGeometry(), mapX, mapY);
          }
        }
      }

      for (const m of masksToClip) {
        m.ctx.restore();
      }
    }
  }

  // PASS 2: Water Polygons (Ocean vs Inland Lakes / Lagoons / Wide Rivers)
  for (const { vt, pxLeft, pxTop, pxW, pxH } of preparedTiles) {
    if (!vt || !vt.layers.water) continue;

    const clipX = Math.floor(pxLeft);
    const clipY = Math.floor(pxTop);
    const clipW = Math.ceil(pxLeft + pxW) - clipX;
    const clipH = Math.ceil(pxTop + pxH) - clipY;

    const layer = vt.layers.water;
    const ext = layer.extent || 4096;
    const mapX = (x) => pxLeft + (x / ext) * pxW;
    const mapY = (y) => pxTop + (y / ext) * pxH;

    oceanM.ctx.save();
    oceanM.ctx.beginPath();
    oceanM.ctx.rect(clipX, clipY, clipW, clipH);
    oceanM.ctx.clip();

    inlandWaterM.ctx.save();
    inlandWaterM.ctx.beginPath();
    inlandWaterM.ctx.rect(clipX, clipY, clipW, clipH);
    inlandWaterM.ctx.clip();

    for (let i = 0; i < layer.length; i++) {
      const feature = layer.feature(i);
      if (feature.type !== 3) continue;
      const cls = feature.properties.class;
      if (cls === 'swimming_pool') continue;
      const geom = feature.loadGeometry();
      if (cls === 'ocean') {
        drawPolygonRings(oceanM.ctx, geom, mapX, mapY);
      } else {
        drawPolygonRings(inlandWaterM.ctx, geom, mapX, mapY);
      }
    }

    oceanM.ctx.restore();
    inlandWaterM.ctx.restore();
  }

  // PASS 3A: Major Highways & Primary Arterials (Dark Grey #555 with 2-bit #AAA AA shoulders)
  for (const cls of ['primary', 'trunk', 'motorway']) {
    if (!allowedRoads.has(cls)) continue;
    const spec = MAJOR_ROAD_SPECS[cls];
    majorRoadsM.ctx.strokeStyle = spec.color;
    majorRoadsM.ctx.lineWidth = spec.scale ? spec.width * roadScale : spec.width;

    for (const { vt, pxLeft, pxTop, pxW, pxH } of preparedTiles) {
      if (!vt || !vt.layers.transportation) continue;
      const layer = vt.layers.transportation;
      const ext = layer.extent || 4096;
      const mapX = (x) => pxLeft + (x / ext) * pxW;
      const mapY = (y) => pxTop + (y / ext) * pxH;

      majorRoadsM.ctx.save();
      majorRoadsM.ctx.beginPath();
      majorRoadsM.ctx.rect(pxLeft - 4, pxTop - 4, pxW + 8, pxH + 8);
      majorRoadsM.ctx.clip();

      for (let i = 0; i < layer.length; i++) {
        const feature = layer.feature(i);
        if (feature.type !== 2) continue;
        const props = feature.properties;
        if (props.class !== cls) continue;
        if (props.brunnel === 'tunnel') continue;
        if (props.ramp === 1) continue;
        drawLineStrings(majorRoadsM.ctx, feature.loadGeometry(), mapX, mapY);
      }

      majorRoadsM.ctx.restore();
    }
  }

  // PASS 3B: Smaller Roads (Secondary 1.35px / Tertiary 1.15px -> Light Grey #AAA)
  for (const cls of ['tertiary', 'secondary']) {
    if (!allowedRoads.has(cls)) continue;
    const spec = SMALL_ROAD_SPECS[cls];
    smallRoadsM.ctx.strokeStyle = spec.color;
    smallRoadsM.ctx.lineWidth = spec.width;

    for (const { vt, pxLeft, pxTop, pxW, pxH } of preparedTiles) {
      if (!vt || !vt.layers.transportation) continue;
      const layer = vt.layers.transportation;
      const ext = layer.extent || 4096;
      const mapX = (x) => pxLeft + (x / ext) * pxW;
      const mapY = (y) => pxTop + (y / ext) * pxH;

      smallRoadsM.ctx.save();
      smallRoadsM.ctx.beginPath();
      smallRoadsM.ctx.rect(pxLeft - 4, pxTop - 4, pxW + 8, pxH + 8);
      smallRoadsM.ctx.clip();

      for (let i = 0; i < layer.length; i++) {
        const feature = layer.feature(i);
        if (feature.type !== 2) continue;
        const props = feature.properties;
        if (props.class !== cls) continue;
        if (props.brunnel === 'tunnel') continue;
        if (props.ramp === 1) continue;
        drawLineStrings(smallRoadsM.ctx, feature.loadGeometry(), mapX, mapY);
      }

      smallRoadsM.ctx.restore();
    }
  }

  // Extract crisp binary masks for area layers and road data
  const isNational = nationalParksM ? extractBinaryMask(nationalParksM.ctx, width, height, 140) : null;
  const isState = stateParksM ? extractBinaryMask(stateParksM.ctx, width, height, 140) : null;
  const isCity = cityParksM ? extractBinaryMask(cityParksM.ctx, width, height, 140) : null;
  const isWetland = wetlandsM ? extractBinaryMask(wetlandsM.ctx, width, height, 140) : null;
  const isOcean = extractBinaryMask(oceanM.ctx, width, height, 140);
  const isInland = extractBinaryMask(inlandWaterM.ctx, width, height, 140);
  const majorRoadData = majorRoadsM.ctx.getImageData(0, 0, width, height).data;
  const isSmallRoad = extractBinaryMask(smallRoadsM.ctx, width, height, 175);

  // Helper to check if a mask pixel lies on its own perimeter (1px crisp outline)
  const isEdge = (mask, idx, x, y) =>
    x > 0 &&
    x < width - 1 &&
    y > 0 &&
    y < height - 1 &&
    (!mask[idx - 1] || !mask[idx + 1] || !mask[idx - width] || !mask[idx + width]);

  // PASS 4: Composite exact 3 base shades (White 255, Light Grey 170, Dark Grey 85)
  const rgba = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      let shade = 255;

      // Park hierarchy (National -> State -> City/County -> Wetlands on top)
      // Each patterned tier also gets a subtle 1px light-grey perimeter so boundaries read crisply
      if (isNational && isNational[idx]) {
        shade = evalFillPattern(x, y, styleNationalParks);
        if (styleNationalParks !== 'solid' && isEdge(isNational, idx, x, y)) shade = 170;
      }
      if (isState && isState[idx]) {
        shade = evalFillPattern(x, y, styleStateParks);
        if (styleStateParks !== 'solid' && isEdge(isState, idx, x, y)) shade = 170;
      }
      if (isCity && isCity[idx]) {
        shade = evalFillPattern(x, y, styleCityParks);
        if (styleCityParks !== 'solid' && isEdge(isCity, idx, x, y)) shade = 170;
      }
      if (isWetland && isWetland[idx]) {
        shade = evalFillPattern(x, y, styleWetlands);
        if (styleWetlands !== 'solid' && isEdge(isWetland, idx, x, y)) shade = 170;
      }

      // Water bodies take precedence over land/parks
      if (isOcean[idx] || isInland[idx]) {
        shade = evalWaterPattern(x, y, styleWater);
      }

      // Seamless coastline & shoreline strokes (zero tile seams!)
      if (showWaterEdge && x > 0 && x < width - 1 && y > 0 && y < height - 1) {
        if (isOcean[idx]) {
          const nearLand1 =
            !isOcean[idx - 1] || !isOcean[idx + 1] || !isOcean[idx - width] || !isOcean[idx + width];
          const nearLand2 =
            x > 1 && x < width - 2 && y > 1 && y < height - 2 &&
            (!isOcean[idx - 2] || !isOcean[idx + 2] || !isOcean[idx - 2 * width] || !isOcean[idx + 2 * width]);
          if (nearLand1 || nearLand2) {
            shade = 85;
          }
        } else if (isInland[idx]) {
          const touchesLand =
            (!isInland[idx - 1] && !isOcean[idx - 1]) ||
            (!isInland[idx + 1] && !isOcean[idx + 1]) ||
            (!isInland[idx - width] && !isOcean[idx - width]) ||
            (!isInland[idx + width] && !isOcean[idx + width]);
          if (touchesLand) {
            shade = 85;
          }
        }
      }

      // Smaller roads in Light Grey (#AAA) for crisp bird contrast;
      // step to Dark Grey (#555) only on bridges crossing solid light-grey water!
      if (isSmallRoad[idx]) {
        const overSolidWater = styleWater === 'solid' && (isOcean[idx] || isInland[idx]);
        shade = overSolidWater ? 85 : 170;
      }

      // Major highways & primary arterials on top in Dark Grey (#555) + 2-bit #AAA AA shoulders
      const rLum = majorRoadData[idx * 4];
      if (rLum < 146) {
        shade = 85;
      } else if (rLum < 225 && shade > 170) {
        shade = 170;
      }

      const out = idx * 4;
      rgba[out] = shade;
      rgba[out + 1] = shade;
      rgba[out + 2] = shade;
      rgba[out + 3] = 255;
    }
  }

  if (baseMapCache.size >= MAX_BASEMAP_CACHE) {
    const oldest = baseMapCache.keys().next().value;
    baseMapCache.delete(oldest);
  }
  baseMapCache.set(cacheKey, rgba);

  return { rgba, cacheKey };
}

module.exports = {
  renderBaseMap,
  resolveTileTemplate,
  classifyParkFeature,
  ROAD_CLASSES_BY_DETAIL,
  VALID_FILL_STYLES,
  VALID_WATER_STYLES,
};
