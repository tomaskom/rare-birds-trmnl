'use strict';

const { latLngToPixel, mercatorToLatLng, clamp } = require('./geo');

const EBIRD_NOTABLE_URL = 'https://api.ebird.org/v2/data/obs/geo/recent/notable';
const EBIRD_RECENT_URL = 'https://api.ebird.org/v2/data/obs/geo/recent';
const USER_AGENT = 'rare-birds-trmnl/1.0 (+https://github.com/tomaskom/rare-birds-trmnl)';

function normalizeSightingsMode(mode) {
  return mode === 'all' ? 'all' : 'notable';
}

function buildEbirdRequest(viewport, options = {}) {
  const sightingsMode = normalizeSightingsMode(options.sightingsMode);
  const distKm = computeSearchDistKm(viewport, options.distKm);
  const back = clamp(Number(options.back) || 7, 1, 30);
  const hotspot = Boolean(options.hotspot);

  const params = new URLSearchParams({
    lat: viewport.lat.toFixed(4),
    lng: viewport.lng.toFixed(4),
    dist: String(distKm),
    hotspot: hotspot ? 'true' : 'false',
    back: String(back),
    maxResults: '300',
  });

  if (sightingsMode === 'all') {
    params.set('cat', 'species');
    params.set('sort', 'date');
    return {
      sightingsMode,
      distKm,
      back,
      hotspot,
      url: `${EBIRD_RECENT_URL}?${params.toString()}`,
    };
  }

  params.set('detail', 'simple');
  return {
    sightingsMode,
    distKm,
    back,
    hotspot,
    url: `${EBIRD_NOTABLE_URL}?${params.toString()}`,
  };
}

const ebirdCache = new Map();
const MAX_EBIRD_CACHE = 100;

function computeSearchDistKm(viewport, overrideDistKm) {
  if (overrideDistKm !== undefined && overrideDistKm !== null && overrideDistKm !== '') {
    const n = Number(overrideDistKm);
    if (Number.isFinite(n) && n > 0) {
      return clamp(Math.round(n), 1, 50);
    }
  }
  // Cover viewport corners with a small buffer; eBird supports 1..50 km
  return clamp(Math.ceil(viewport.cornerRadiusKm * 1.1), 1, 50);
}

/**
 * Filter, project to display pixels, and apply hotspot-aware location deduplication:
 *  1. Group valid, visible observations by location (locId or rounded lat/lng).
 *  2. Keep every hotspot location with all of its unique species.
 *  3. For each non-hotspot location, find any hotspot within `hotspotMergePx` display
 *     pixels (automatically zoom-dependent) and remove ONLY the species that are
 *     already reported at those nearby hotspots.
 *  4. Keep the non-hotspot location with whatever unique species remain; ONLY drop
 *     the non-hotspot pin if ZERO unique species remain after matching hotspots.
 */
function projectAndFilterSightings(rawObservations, viewport, maxSightings = 40, options = {}) {
  const cap = clamp(Number(maxSightings) || 40, 1, 60);
  const hotspotMergePx = Number.isFinite(options.hotspotMergePx) ? options.hotspotMergePx : 24;
  // Two 8px dots + 1.5px halos visually touch/overlap when centers are <= 12px apart
  const dotOverlapPx = Number.isFinite(options.dotOverlapPx) ? options.dotOverlapPx : 12;

  // 1. Group all valid, visible observations by location
  const locationsMap = new Map();

  for (let idx = 0; idx < rawObservations.length; idx++) {
    const obs = rawObservations[idx];
    if (obs.obsValid === false) continue;

    const lat = Number(obs.lat);
    const lng = Number(obs.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    const pos = latLngToPixel(lat, lng, viewport);
    if (!pos.isVisible) continue;

    // Keep sightings slightly inside the 800x480 frame so dots aren't half-clipped
    if (pos.x < 8 || pos.x > viewport.width - 8 || pos.y < 8 || pos.y > viewport.height - 8) {
      continue;
    }

    const comName = String(obs.comName || '').trim();
    if (!comName) continue;

    const isHotspot = obs.locationPrivate === false;
    const locKey =
      obs.locId && String(obs.locId).trim()
        ? `id:${obs.locId}`
        : `ll:${lat.toFixed(5)},${lng.toFixed(5)}`;

    let loc = locationsMap.get(locKey);
    if (!loc) {
      loc = {
        locKey,
        locId: obs.locId || '',
        locName: obs.locName || '',
        isHotspot,
        locationPrivate: !isHotspot,
        lat,
        lng,
        x: pos.x,
        y: pos.y,
        firstIdx: idx,
        speciesMap: new Map(), // comName -> observation record
      };
      locationsMap.set(locKey, loc);
    } else if (isHotspot) {
      loc.isHotspot = true;
      loc.locationPrivate = false;
    }

    if (!loc.speciesMap.has(comName)) {
      loc.speciesMap.set(comName, {
        speciesCode: obs.speciesCode || '',
        comName,
        sciName: obs.sciName || '',
        locId: loc.locId,
        locName: loc.locName,
        obsDt: obs.obsDt || '',
        howMany: obs.howMany ?? 1,
        locationPrivate: loc.locationPrivate,
        isHotspot: loc.isHotspot,
        lat,
        lng,
        x: pos.x,
        y: pos.y,
        _origIdx: idx,
      });
    }
  }

  const allLocations = [...locationsMap.values()];
  const hotspotLocations = allLocations.filter((l) => l.isHotspot);
  const nonHotspotLocations = allLocations.filter((l) => !l.isHotspot);

  // 2. Pass A: For each non-hotspot within `hotspotMergePx` of nearby hotspot(s),
  //    strip ONLY species already covered by those hotspots (drop pin only if empty).
  for (const nh of nonHotspotLocations) {
    const nearbyHotspots = hotspotLocations.filter(
      (h) => Math.hypot(nh.x - h.x, nh.y - h.y) <= hotspotMergePx
    );
    if (nearbyHotspots.length === 0) continue;

    const coveredSpecies = new Set();
    for (const h of nearbyHotspots) {
      for (const comName of h.speciesMap.keys()) {
        coveredSpecies.add(comName);
      }
    }
    for (const comName of [...nh.speciesMap.keys()]) {
      if (coveredSpecies.has(comName)) {
        nh.speciesMap.delete(comName);
      }
    }
  }

  // 3. Pass B: When any two surviving pins have physically overlapping dots (<= dotOverlapPx),
  //    prefer hotspots (then richer / more recent pins) and strip shared species from the
  //    secondary overlapping pin (dropping the secondary pin only if zero unique birds remain).
  const activeLocations = allLocations
    .filter((l) => l.speciesMap.size > 0)
    .sort((a, b) => {
      if (a.isHotspot !== b.isHotspot) return a.isHotspot ? -1 : 1;
      if (b.speciesMap.size !== a.speciesMap.size) return b.speciesMap.size - a.speciesMap.size;
      return a.firstIdx - b.firstIdx;
    });

  const acceptedLocations = [];
  for (const loc of activeLocations) {
    for (const prev of acceptedLocations) {
      if (Math.hypot(loc.x - prev.x, loc.y - prev.y) <= dotOverlapPx) {
        for (const comName of [...loc.speciesMap.keys()]) {
          if (prev.speciesMap.has(comName)) {
            loc.speciesMap.delete(comName);
          }
        }
      }
    }
    if (loc.speciesMap.size > 0) {
      acceptedLocations.push(loc);
    }
  }

  // 4. Flatten surviving observations, restore recency ordering, and apply maxSightings cap
  const kept = [];
  for (const loc of acceptedLocations) {
    for (const obs of loc.speciesMap.values()) {
      kept.push(obs);
    }
  }

  kept.sort((a, b) => a._origIdx - b._origIdx);
  return kept.slice(0, cap).map(({ _origIdx, ...clean }) => clean);
}

/**
 * Deterministic sample sightings distributed across any viewport so users can
 * preview the exact e-ink marker/legend layout before configuring an eBird key.
 */
function generateSampleSightings(viewport, sightingsMode = 'notable') {
  const mode = normalizeSightingsMode(sightingsMode);
  const sampleSpecies =
    mode === 'all'
      ? [
          { comName: "Anna's Hummingbird", sciName: 'Calypte anna', speciesCode: 'annhum', fx: 0.34, fy: 0.62, sampleLifer: false },
          { comName: 'California Scrub-Jay', sciName: 'Aphelocoma californica', speciesCode: 'cowscj1', fx: 0.56, fy: 0.58, sampleLifer: false },
          { comName: 'Acorn Woodpecker', sciName: 'Melanerpes formicivorus', speciesCode: 'acowoo', fx: 0.42, fy: 0.48, sampleLifer: false },
          { comName: 'Red-shouldered Hawk', sciName: 'Buteo lineatus', speciesCode: 'reshaw', fx: 0.62, fy: 0.44, sampleLifer: true },
          { comName: 'Great Blue Heron', sciName: 'Ardea herodias', speciesCode: 'grbher3', fx: 0.48, fy: 0.71, sampleLifer: false },
          { comName: 'Black Phoebe', sciName: 'Sayornis nigricans', speciesCode: 'blkpho', fx: 0.25, fy: 0.52, sampleLifer: false },
          { comName: 'Chestnut-backed Chickadee', sciName: 'Poecile rufescens', speciesCode: 'chbchi', fx: 0.68, fy: 0.66, sampleLifer: false },
          { comName: 'House Finch', sciName: 'Haemorhous mexicanus', speciesCode: 'houfin', fx: 0.38, fy: 0.36, sampleLifer: false },
          { comName: 'California Scrub-Jay', sciName: 'Aphelocoma californica', speciesCode: 'cowscj1', fx: 0.52, fy: 0.65, sampleLifer: false },
        ]
      : [
          { comName: 'Black-and-white Warbler', sciName: 'Mniotilta varia', speciesCode: 'bawwar', fx: 0.34, fy: 0.62, sampleLifer: true },
          { comName: 'Tropical Kingbird', sciName: 'Tyrannus melancholicus', speciesCode: 'trokin', fx: 0.56, fy: 0.58, sampleLifer: false },
          { comName: 'Palm Warbler', sciName: 'Setophaga palmarum', speciesCode: 'palwar', fx: 0.42, fy: 0.48, sampleLifer: false },
          { comName: 'Summer Tanager', sciName: 'Piranga rubra', speciesCode: 'sumtan', fx: 0.62, fy: 0.44, sampleLifer: false },
          { comName: 'Tufted Duck', sciName: 'Aythya fuligula', speciesCode: 'tufduc', fx: 0.48, fy: 0.71, sampleLifer: true },
          { comName: 'Clay-colored Sparrow', sciName: 'Spizella pallida', speciesCode: 'clcspa', fx: 0.25, fy: 0.52, sampleLifer: false },
          { comName: 'Northern Waterthrush', sciName: 'Parkesia noveboracensis', speciesCode: 'norwat', fx: 0.68, fy: 0.66, sampleLifer: false },
          { comName: 'Orchard Oriole', sciName: 'Icterus spurius', speciesCode: 'orcori', fx: 0.38, fy: 0.36, sampleLifer: false },
          { comName: 'Tropical Kingbird', sciName: 'Tyrannus melancholicus', speciesCode: 'trokin', fx: 0.52, fy: 0.65, sampleLifer: false },
        ];

  return sampleSpecies.map((s, idx) => {
    const mx = viewport.xMin + (viewport.xMax - viewport.xMin) * s.fx;
    const my = viewport.yMax - (viewport.yMax - viewport.yMin) * s.fy;
    const ll = mercatorToLatLng(mx, my);
    return {
      speciesCode: s.speciesCode || `sample${idx}`,
      comName: s.comName,
      sciName: s.sciName || '',
      locId: `L${idx}`,
      locName: 'Sample Location',
      obsDt: new Date().toISOString().slice(0, 16).replace('T', ' '),
      howMany: 1,
      lat: ll.lat,
      lng: ll.lng,
      x: Math.round(viewport.width * s.fx),
      y: Math.round(viewport.height * s.fy),
      sampleLifer: Boolean(s.sampleLifer),
    };
  });
}

async function fetchSightings(viewport, config = {}) {
  const apiKey = (config.ebirdApiKey || process.env.EBIRD_API_KEY || '').trim();
  const req = buildEbirdRequest(viewport, config);
  const { sightingsMode, distKm, back, hotspot, url } = req;
  const maxSightings = clamp(Number(config.maxSightings) || 40, 1, 60);

  if (config.sample) {
    return {
      sightings: generateSampleSightings(viewport, sightingsMode),
      sightingsMode,
      distKm,
      back,
      source: 'sample',
      warning: null,
    };
  }

  if (!apiKey || apiKey === 'your_ebird_api_key_here') {
    return {
      sightings: [],
      sightingsMode,
      distKm,
      back,
      source: 'unconfigured',
      warning: 'Set EBIRD_API_KEY to load live sightings',
    };
  }

  const cacheKey = [
    sightingsMode,
    viewport.lat.toFixed(4),
    viewport.lng.toFixed(4),
    distKm,
    back,
    hotspot ? '1' : '0',
    apiKey.slice(-6),
  ].join('|');

  const ttlMs = Number(process.env.EBIRD_CACHE_TTL_SEC || 900) * 1000;
  const cached = ebirdCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return {
      sightings: projectAndFilterSightings(cached.raw, viewport, maxSightings),
      sightingsMode,
      distKm,
      back,
      source: 'cache',
      fetchedAt: cached.fetchedAt,
      warning: null,
    };
  }

  try {
    const res = await fetch(url, {
      headers: {
        'X-eBirdApiToken': apiKey,
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(12000),
    });

    if (!res.ok) {
      throw new Error(`eBird API HTTP ${res.status}`);
    }

    const raw = await res.json();
    if (!Array.isArray(raw)) {
      throw new Error('Unexpected eBird API response format');
    }

    const fetchedAt = new Date();
    if (ebirdCache.size >= MAX_EBIRD_CACHE) {
      const oldest = ebirdCache.keys().next().value;
      ebirdCache.delete(oldest);
    }
    ebirdCache.set(cacheKey, {
      raw,
      fetchedAt,
      expiresAt: Date.now() + ttlMs,
    });

    return {
      sightings: projectAndFilterSightings(raw, viewport, maxSightings),
      sightingsMode,
      distKm,
      back,
      source: 'live',
      fetchedAt,
      warning: null,
    };
  } catch (err) {
    // Serve stale cached data if available rather than blanking the display
    if (cached) {
      return {
        sightings: projectAndFilterSightings(cached.raw, viewport, maxSightings),
        sightingsMode,
        distKm,
        back,
        source: 'stale-cache',
        fetchedAt: cached.fetchedAt,
        warning: `eBird stale (${err.message})`,
      };
    }
    return {
      sightings: [],
      sightingsMode,
      distKm,
      back,
      source: 'error',
      warning: err.message,
    };
  }
}

module.exports = {
  normalizeSightingsMode,
  buildEbirdRequest,
  computeSearchDistKm,
  projectAndFilterSightings,
  generateSampleSightings,
  fetchSightings,
  fetchNotableSightings: fetchSightings,
};
