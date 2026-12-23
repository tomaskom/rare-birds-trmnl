'use strict';

const crypto = require('crypto');
const { computeViewport, clamp } = require('./geo');
const { renderBaseMap } = require('./mapRenderer');
const { fetchSightings } = require('./ebird');
const { fetchMeLifeList, getLastMeApiError } = require('./meApi');
const { renderDisplayPng } = require('./displayRenderer');

/**
 * Parse a stateless display config from HTTP query parameters.
 */
function parseConfigFromQuery(query = {}, fallbackProfile = {}) {
  const parseBool = (val, def) => {
    if (val === undefined) return def;
    return val === '1' || val === 'true' || val === 'yes' || val === true;
  };

  const lat = query.lat !== undefined ? Number(query.lat) : Number(fallbackProfile.lat ?? 36.99387);
  const lng = query.lng !== undefined ? Number(query.lng) : Number(fallbackProfile.lng ?? -122.02153);
  const zoom = query.zoom !== undefined ? Number(query.zoom) : Number(fallbackProfile.zoom ?? 11.95);
  const sightingsMode = ['notable', 'all'].includes(query.sightingsMode)
    ? query.sightingsMode
    : (fallbackProfile.sightingsMode === 'all' ? 'all' : 'notable');
  const defaultSubtitle = sightingsMode === 'all' ? 'Recent Bird Sightings' : 'Rare Bird Sightings';

  return {
    id: fallbackProfile.id || 'custom',
    titleCity: query.titleCity !== undefined ? String(query.titleCity) : (query.title !== undefined ? String(query.title) : (fallbackProfile.titleCity ?? 'Santa Cruz')),
    titleSubtitle: query.titleSubtitle !== undefined ? String(query.titleSubtitle) : (query.subtitle !== undefined ? String(query.subtitle) : (fallbackProfile.titleSubtitle ?? defaultSubtitle)),
    lat: Number.isFinite(lat) ? lat : 36.99387,
    lng: Number.isFinite(lng) ? lng : -122.02153,
    zoom: Number.isFinite(zoom) ? clamp(zoom, 7, 16) : 11.95,
    back: clamp(Number(query.back ?? fallbackProfile.back ?? 7) || 7, 1, 30),
    distKm: query.distKm !== undefined && query.distKm !== '' ? Number(query.distKm) : (fallbackProfile.distKm ?? null),
    sightingsMode,
    showLifers: parseBool(query.showLifers, fallbackProfile.showLifers !== false),
    hotspot: parseBool(query.hotspot, Boolean(fallbackProfile.hotspot)),
    maxSightings: clamp(Number(query.maxSightings ?? fallbackProfile.maxSightings ?? 40) || 40, 1, 60),
    roadDetail: ['minimal', 'standard', 'detailed'].includes(query.roadDetail)
      ? query.roadDetail
      : (fallbackProfile.roadDetail || 'standard'),
    showParks: parseBool(query.showParks, fallbackProfile.showParks !== false),
    showWaterEdge: parseBool(query.showWaterEdge, Boolean(fallbackProfile.showWaterEdge)),
    styleCityParks: query.styleCityParks || fallbackProfile.styleCityParks || 'hatch',
    styleStateParks: query.styleStateParks || fallbackProfile.styleStateParks || 'hatch-wide',
    styleNationalParks: query.styleNationalParks || fallbackProfile.styleNationalParks || 'crosshatch',
    styleWetlands: query.styleWetlands || fallbackProfile.styleWetlands || 'stipple',
    styleWater: query.styleWater || fallbackProfile.styleWater || 'solid',
    keyPosition: ['auto', 'top-right', 'bottom-left', 'bottom-right'].includes(query.keyPosition)
      ? query.keyPosition
      : (fallbackProfile.keyPosition || 'auto'),
    timezone: String(query.tz || query.timezone || fallbackProfile.timezone || 'America/Los_Angeles'),
    refreshRateSec: clamp(Number(query.refreshRateSec ?? fallbackProfile.refreshRateSec ?? 7200) || 7200, 300, 86400),
    bedtimeStart: fallbackProfile.bedtimeStart ?? null,
    bedtimeEnd: fallbackProfile.bedtimeEnd ?? null,
    ebirdApiKey: fallbackProfile.ebirdApiKey || '',
    sample: parseBool(query.sample, false),
  };
}

/**
 * Calculate the next BYOS sleep interval in seconds, honoring an optional
 * overnight bedtime window (matching esp32-ebird-epd's BED_TIME / WAKE_TIME).
 */
function computeSmartRefreshRateSec(config, now = new Date()) {
  const baseSec = clamp(Number(config.refreshRateSec) || 7200, 300, 86400);
  const bed = config.bedtimeStart;
  const wake = config.bedtimeEnd;

  if (bed === null || bed === undefined || wake === null || wake === undefined || bed === wake) {
    return baseSec;
  }

  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: config.timezone || 'America/Los_Angeles',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(now);

    const curHour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    const curMin = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    const nowMin = curHour * 60 + curMin;
    const nextMin = (nowMin + Math.round(baseSec / 60)) % 1440;

    const inBedtime = (hour) => {
      if (bed > wake) {
        return hour >= bed || hour < wake;
      }
      return hour >= bed && hour < wake;
    };

    const nextHour = Math.floor(nextMin / 60);
    if (inBedtime(curHour) || inBedtime(nextHour)) {
      const wakeMin = wake * 60;
      let minutesUntilWake = wakeMin - nowMin;
      if (minutesUntilWake <= 0) minutesUntilWake += 1440;
      return clamp(minutesUntilWake * 60, 300, 14 * 3600);
    }
  } catch {
    // Fall back to base interval on invalid timezone
  }

  return baseSec;
}

/**
 * End-to-end rendering pipeline:
 *   config -> viewport -> base 4-shade map + eBird sightings -> 2-bit 800x480 PNG
 */
async function renderForConfig(config) {
  const viewport = computeViewport({
    lat: config.lat,
    lng: config.lng,
    zoom: config.zoom,
  });

  const showLifers = config.showLifers !== false;
  const [baseMap, ebird, lifeList] = await Promise.all([
    renderBaseMap(viewport, {
      roadDetail: config.roadDetail,
      showParks: config.showParks,
      showWaterEdge: config.showWaterEdge,
      styleCityParks: config.styleCityParks,
      styleStateParks: config.styleStateParks,
      styleNationalParks: config.styleNationalParks,
      styleWetlands: config.styleWetlands,
      styleWater: config.styleWater,
    }),
    fetchSightings(viewport, config),
    showLifers ? fetchMeLifeList() : Promise.resolve(null),
  ]);

  const lifeListActive = Boolean(showLifers && lifeList && lifeList.active);
  const lifeListCount = lifeListActive ? lifeList.count : null;
  const lifeListError = showLifers && !lifeListActive ? getLastMeApiError() : null;
  const annotatedSightings = ebird.sightings.map((s) => {
    let isLifer = false;
    if (lifeListActive) {
      isLifer = !lifeList.match(s);
    } else if (showLifers && config.sample) {
      isLifer = Boolean(s.sampleLifer);
    }
    return { ...s, isLifer };
  });

  const rendered = renderDisplayPng({
    baseMapRgba: baseMap.rgba,
    viewport,
    sightings: annotatedSightings,
    config,
    meta: {
      sightingsMode: ebird.sightingsMode,
      lifeListActive,
      distKm: ebird.distKm,
      back: ebird.back,
      source: ebird.source,
      fetchedAt: ebird.fetchedAt,
      warning: ebird.warning,
    },
  });

  const contentHash = crypto
    .createHash('sha1')
    .update(rendered.pngBuffer)
    .digest('hex')
    .slice(0, 10);

  return {
    ...rendered,
    contentHash,
    viewport,
    sightingsMode: ebird.sightingsMode,
    lifeListActive,
    lifeListCount,
    lifeListError,
    distKm: ebird.distKm,
    source: ebird.source,
    warning: ebird.warning,
    fetchedAt: ebird.fetchedAt || new Date(),
  };
}

module.exports = {
  parseConfigFromQuery,
  computeSmartRefreshRateSec,
  renderForConfig,
};
