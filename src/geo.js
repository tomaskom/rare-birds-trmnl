'use strict';

const DISPLAY_WIDTH = 800;
const DISPLAY_HEIGHT = 480;
const EARTH_RADIUS = 6378137.0;
const MAX_MERCATOR = Math.PI * EARTH_RADIUS; // 20037508.342789244
const WORLD_METERS = 2 * MAX_MERCATOR;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const MAX_LAT = 85.05112878;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function latLngToMercator(lat, lng) {
  const clampedLat = clamp(Number(lat), -MAX_LAT, MAX_LAT);
  const clampedLng = clamp(Number(lng), -180, 180);
  const x = clampedLng * DEG_TO_RAD * EARTH_RADIUS;
  const latRad = clampedLat * DEG_TO_RAD;
  const y = EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + latRad / 2));
  return { x, y };
}

function mercatorToLatLng(x, y) {
  const lng = (x / EARTH_RADIUS) * RAD_TO_DEG;
  const lat = (2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2) * RAD_TO_DEG;
  return { lat, lng };
}

/**
 * Compute Web Mercator viewport bounds for an 800x480 display centered at (lat, lng)
 * with continuous Web Mercator zoom (e.g., 12.87 matches the original Santa Cruz ESP32 map).
 */
function computeViewport({ lat, lng, zoom = 12.85, width = DISPLAY_WIDTH, height = DISPLAY_HEIGHT }) {
  const safeLat = clamp(Number(lat), -82, 82);
  const safeLng = clamp(Number(lng), -180, 180);
  const safeZoom = clamp(Number(zoom), 7, 16);

  const center = latLngToMercator(safeLat, safeLng);
  // Standard 256px Web Mercator meters-per-pixel
  const metersPerPixel = WORLD_METERS / (256 * Math.pow(2, safeZoom));

  const halfW = (width * metersPerPixel) / 2;
  const halfH = (height * metersPerPixel) / 2;

  const xMin = center.x - halfW;
  const xMax = center.x + halfW;
  const yMin = center.y - halfH;
  const yMax = center.y + halfH;

  const sw = mercatorToLatLng(xMin, yMin);
  const ne = mercatorToLatLng(xMax, yMax);

  // Ground-scale dimensions in km (corrected for Web Mercator latitude distortion)
  const cosLat = Math.cos(safeLat * DEG_TO_RAD);
  const groundWidthKm = ((xMax - xMin) * cosLat) / 1000;
  const groundHeightKm = ((yMax - yMin) * cosLat) / 1000;
  const cornerRadiusKm = Math.hypot(groundWidthKm / 2, groundHeightKm / 2);

  return {
    lat: safeLat,
    lng: safeLng,
    zoom: safeZoom,
    width,
    height,
    metersPerPixel,
    xMin,
    xMax,
    yMin,
    yMax,
    bounds: {
      south: sw.lat,
      west: sw.lng,
      north: ne.lat,
      east: ne.lng,
    },
    groundWidthKm,
    groundHeightKm,
    cornerRadiusKm,
  };
}

function mercatorToPixel(mx, my, viewport) {
  const x = ((mx - viewport.xMin) / (viewport.xMax - viewport.xMin)) * viewport.width;
  const y = ((viewport.yMax - my) / (viewport.yMax - viewport.yMin)) * viewport.height;
  return { x, y };
}

function latLngToPixel(lat, lng, viewport) {
  const m = latLngToMercator(lat, lng);
  const px = mercatorToPixel(m.x, m.y, viewport);
  const x = Math.round(px.x);
  const y = Math.round(px.y);
  const isVisible = x >= 0 && x < viewport.width && y >= 0 && y < viewport.height;
  return { x, y, isVisible };
}

function tileBoundsMercator(z, tx, ty) {
  const n = Math.pow(2, z);
  const tileMeters = WORLD_METERS / n;
  const xMin = -MAX_MERCATOR + tx * tileMeters;
  const xMax = xMin + tileMeters;
  const yMax = MAX_MERCATOR - ty * tileMeters;
  const yMin = yMax - tileMeters;
  return { xMin, xMax, yMin, yMax, tileMeters };
}

function getTilesForViewport(viewport, tileZoom) {
  const z = clamp(Math.round(tileZoom), 0, 14);
  const n = Math.pow(2, z);
  const tileMeters = WORLD_METERS / n;

  const minTx = Math.floor((viewport.xMin + MAX_MERCATOR) / tileMeters);
  const maxTx = Math.floor((viewport.xMax + MAX_MERCATOR) / tileMeters);
  const minTy = clamp(Math.floor((MAX_MERCATOR - viewport.yMax) / tileMeters), 0, n - 1);
  const maxTy = clamp(Math.floor((MAX_MERCATOR - viewport.yMin) / tileMeters), 0, n - 1);

  const tiles = [];
  for (let ty = minTy; ty <= maxTy; ty++) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      // Wrap X across antimeridian for tile fetch while preserving unwrapped tx for rendering
      const wrappedX = ((tx % n) + n) % n;
      tiles.push({ z, x: wrappedX, y: ty, unwrappedX: tx });
    }
  }
  return tiles;
}

module.exports = {
  DISPLAY_WIDTH,
  DISPLAY_HEIGHT,
  EARTH_RADIUS,
  MAX_MERCATOR,
  WORLD_METERS,
  clamp,
  latLngToMercator,
  mercatorToLatLng,
  computeViewport,
  mercatorToPixel,
  latLngToPixel,
  tileBoundsMercator,
  getTilesForViewport,
};
