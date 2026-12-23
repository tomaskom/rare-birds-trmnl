'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const http = require('http');
const { computeViewport, latLngToMercator, mercatorToLatLng, latLngToPixel } = require('../src/geo');
const { encode2BitGrayscalePng, quantize2Bit } = require('../src/png2bit');
const { buildEbirdRequest, projectAndFilterSightings, generateSampleSightings } = require('../src/ebird');
const { buildCompactLifeListIndex, clearLifeListCache, fetchMeLifeList } = require('../src/meApi');
const { renderDisplayPng } = require('../src/displayRenderer');
const { parseConfigFromQuery, computeSmartRefreshRateSec } = require('../src/renderPipeline');
const { Store } = require('../src/store');
const { createApp } = require('../src/server');

describe('geo math', () => {
  it('round-trips lat/lng <-> Web Mercator accurately', () => {
    const lat = 36.9803;
    const lng = -122.018;
    const m = latLngToMercator(lat, lng);
    const back = mercatorToLatLng(m.x, m.y);
    assert.ok(Math.abs(back.lat - lat) < 1e-6);
    assert.ok(Math.abs(back.lng - lng) < 1e-6);
  });

  it('computes 800x480 viewport centered on target coordinate', () => {
    const vp = computeViewport({ lat: 36.9803, lng: -122.018, zoom: 12.87 });
    const centerPx = latLngToPixel(36.9803, -122.018, vp);
    assert.equal(centerPx.x, 400);
    assert.equal(centerPx.y, 240);
    assert.equal(centerPx.isVisible, true);
    assert.ok(vp.groundWidthKm > 10 && vp.groundWidthKm < 16);
  });
});

describe('2-bit grayscale PNG encoder', () => {
  it('quantizes into exact 4 shades without dithering', () => {
    assert.equal(quantize2Bit(0), 0);
    assert.equal(quantize2Bit(85), 1);
    assert.equal(quantize2Bit(170), 2);
    assert.equal(quantize2Bit(255), 3);
  });

  it('produces valid 2-bit Grayscale PNG headers under 90 KB', () => {
    const w = 800;
    const h = 480;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      const shade = ((i / 4) % 4) * 85;
      rgba[i] = shade;
      rgba[i + 1] = shade;
      rgba[i + 2] = shade;
      rgba[i + 3] = 255;
    }
    const png = encode2BitGrayscalePng(rgba, w, h);
    // PNG magic signature
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    // IHDR chunk width, height, bitDepth=2, colorType=0
    assert.equal(png.readUInt32BE(16), 800);
    assert.equal(png.readUInt32BE(20), 480);
    assert.equal(png[24], 2);
    assert.equal(png[25], 0);
    assert.ok(png.length < 90000);
  });
});

describe('eBird filtering & display compositor', () => {
  it('filters invalid, out-of-bounds, and duplicate sightings', () => {
    const vp = computeViewport({ lat: 36.9803, lng: -122.018, zoom: 12.87 });
    const raw = [
      { comName: 'Tropical Kingbird', lat: 36.975, lng: -122.02, obsValid: true, locationPrivate: true },
      { comName: 'Tropical Kingbird', lat: 36.975, lng: -122.02, obsValid: true, locationPrivate: true }, // dup
      { comName: 'Invalid Bird', lat: 36.975, lng: -122.01, obsValid: false, locationPrivate: true },
      { comName: 'Far Away Bird', lat: 40.7128, lng: -74.006, obsValid: true, locationPrivate: false },
    ];
    const filtered = projectAndFilterSightings(raw, vp, 40);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].comName, 'Tropical Kingbird');
  });

  it('strips only matching hotspot species from nearby non-hotspots and removes non-hotspot only when no unique birds remain', () => {
    const vpZoomedOut = computeViewport({ lat: 36.9803, lng: -122.018, zoom: 12.87 });
    const vpZoomedIn = computeViewport({ lat: 36.975, lng: -122.02, zoom: 15.0 });
    const raw = [
      // Private spot A (~220m east of hotspot): has Tropical Kingbird (at hotspot) + Palm Warbler (unique!)
      { comName: 'Tropical Kingbird', lat: 36.975, lng: -122.0175, obsValid: true, locationPrivate: true, locId: 'L_PRIV_MIXED' },
      { comName: 'Palm Warbler', lat: 36.975, lng: -122.0175, obsValid: true, locationPrivate: true, locId: 'L_PRIV_MIXED' },
      // Private spot B (~150m west of hotspot): ONLY has Tropical Kingbird (covered by hotspot -> entire pin removed)
      { comName: 'Tropical Kingbird', lat: 36.975, lng: -122.0218, obsValid: true, locationPrivate: true, locId: 'L_PRIV_ONLY_DUP' },
      // Official hotspot: has Tropical Kingbird
      { comName: 'Tropical Kingbird', lat: 36.975, lng: -122.020, obsValid: true, locationPrivate: false, locId: 'L_HOT' },
      // Same species far away across town -> must be preserved!
      { comName: 'Tropical Kingbird', lat: 36.975, lng: -121.970, obsValid: true, locationPrivate: true, locId: 'L_FAR' },
    ];

    const outZoomedOut = projectAndFilterSightings(raw, vpZoomedOut, 40);
    // Expected: L_HOT (Kingbird), L_PRIV_MIXED (Palm Warbler ONLY), L_FAR (Kingbird). L_PRIV_ONLY_DUP removed!
    assert.equal(outZoomedOut.length, 3);
    assert.ok(outZoomedOut.some((s) => s.locId === 'L_HOT' && s.comName === 'Tropical Kingbird'));
    assert.ok(outZoomedOut.some((s) => s.locId === 'L_PRIV_MIXED' && s.comName === 'Palm Warbler'));
    assert.ok(!outZoomedOut.some((s) => s.locId === 'L_PRIV_MIXED' && s.comName === 'Tropical Kingbird'));
    assert.ok(!outZoomedOut.some((s) => s.locId === 'L_PRIV_ONLY_DUP'));
    assert.ok(outZoomedOut.some((s) => s.locId === 'L_FAR' && s.comName === 'Tropical Kingbird'));

    // Zoomed way in (z15), 220m is >24px so L_PRIV_MIXED keeps BOTH birds!
    const outZoomedIn = projectAndFilterSightings(raw, vpZoomedIn, 40);
    assert.ok(outZoomedIn.some((s) => s.locId === 'L_PRIV_MIXED' && s.comName === 'Tropical Kingbird'));
    assert.ok(outZoomedIn.some((s) => s.locId === 'L_PRIV_MIXED' && s.comName === 'Palm Warbler'));
  });

  it('picks one dot when two same-species pins physically overlap (<=12px), keeping unique species', () => {
    const vp = computeViewport({ lat: 36.9803, lng: -122.018, zoom: 11.5 });
    const raw = [
      // Two overlapping non-hotspots (~5px apart at z11.5) both with Orchard Oriole; second also has unique Royal Tern
      { comName: 'Orchard Oriole', lat: 37.00, lng: -122.15, obsValid: true, locationPrivate: true, locId: 'P1' },
      { comName: 'Orchard Oriole', lat: 37.00, lng: -122.148, obsValid: true, locationPrivate: true, locId: 'P2' },
      { comName: 'Royal Tern', lat: 37.00, lng: -122.148, obsValid: true, locationPrivate: true, locId: 'P2' },
      // Two overlapping hotspots (~6px apart at z11.5) both with ONLY Black Skimmer -> collapses to 1 dot!
      { comName: 'Black Skimmer', lat: 36.96, lng: -121.98, obsValid: true, locationPrivate: false, locId: 'H1' },
      { comName: 'Black Skimmer', lat: 36.961, lng: -121.977, obsValid: true, locationPrivate: false, locId: 'H2' },
    ];
    const out = projectAndFilterSightings(raw, vp, 40);
    const orioles = out.filter((s) => s.comName === 'Orchard Oriole');
    const terns = out.filter((s) => s.comName === 'Royal Tern');
    const skimmers = out.filter((s) => s.comName === 'Black Skimmer');
    assert.equal(orioles.length, 1);
    assert.equal(terns.length, 1);
    assert.equal(skimmers.length, 1);
  });

  it('composites title, markers, labels, and legend into a valid 2-bit PNG', () => {
    const vp = computeViewport({ lat: 36.9803, lng: -122.018, zoom: 12.87 });
    const baseMapRgba = new Uint8ClampedArray(800 * 480 * 4).fill(255);
    const sightings = generateSampleSightings(vp);
    const out = renderDisplayPng({
      baseMapRgba,
      viewport: vp,
      sightings,
      config: { titleCity: 'Santa Cruz', titleSubtitle: 'Rare Bird Sightings', timezone: 'America/Los_Angeles' },
      meta: { source: 'sample', back: 7 },
    });
    assert.equal(out.width, 800);
    assert.equal(out.height, 480);
    assert.equal(out.pngBuffer[24], 2); // 2-bit
    assert.equal(out.pngBuffer[25], 0); // grayscale
    assert.ok(out.byteLength < 90000);
    assert.equal(out.speciesCount, 8);
    assert.equal(out.sightingCount, 9);
    assert.equal(out.keyPositionUsed, 'top-right');
  });

  it('auto-moves species key corner when a bird sighting lies under top-right', () => {
    const vp = computeViewport({ lat: 36.9803, lng: -122.018, zoom: 11.5 });
    const baseMapRgba = new Uint8ClampedArray(800 * 480 * 4).fill(255);
    const sightings = [
      { comName: "Costa's Hummingbird", x: 700, y: 40, isHotspot: false },
    ];
    const autoOut = renderDisplayPng({
      baseMapRgba,
      viewport: vp,
      sightings,
      config: { titleCity: 'Santa Cruz', titleSubtitle: 'Rare Bird Sightings', keyPosition: 'auto' },
      meta: { source: 'live', back: 7 },
    });
    assert.equal(autoOut.keyPositionUsed, 'bottom-left');

    const pinnedOut = renderDisplayPng({
      baseMapRgba,
      viewport: vp,
      sightings,
      config: { titleCity: 'Santa Cruz', titleSubtitle: 'Rare Bird Sightings', keyPosition: 'bottom-right' },
      meta: { source: 'live', back: 7 },
    });
    assert.equal(pinnedOut.keyPositionUsed, 'bottom-right');
  });

  it('selects /geo/recent for all-birds mode and /geo/recent/notable for notable mode', () => {
    const vp = computeViewport({ lat: 36.9803, lng: -122.018, zoom: 12.87 });
    const notableReq = buildEbirdRequest(vp, { sightingsMode: 'notable', back: 5, hotspot: true });
    assert.equal(notableReq.sightingsMode, 'notable');
    assert.ok(notableReq.url.startsWith('https://api.ebird.org/v2/data/obs/geo/recent/notable?'));
    assert.ok(notableReq.url.includes('detail=simple'));
    assert.ok(notableReq.url.includes('hotspot=true'));

    const allReq = buildEbirdRequest(vp, { sightingsMode: 'all', back: 3, hotspot: false });
    assert.equal(allReq.sightingsMode, 'all');
    assert.ok(allReq.url.startsWith('https://api.ebird.org/v2/data/obs/geo/recent?'));
    assert.ok(!allReq.url.includes('/notable'));
    assert.ok(allReq.url.includes('cat=species'));
    assert.ok(allReq.url.includes('sort=date'));

    const sampleAll = generateSampleSightings(vp, 'all');
    assert.equal(sampleAll.length, 9);
    assert.ok(sampleAll.some((s) => s.comName === "Anna's Hummingbird"));
  });

  it('caps plotted map sightings to the 19 species shown in the Species Key when overflowing', () => {
    const vp = computeViewport({ lat: 36.9803, lng: -122.018, zoom: 11.5 });
    const baseMapRgba = new Uint8ClampedArray(800 * 480 * 4).fill(255);
    // 25 unique species; species #20..#25 sit under top-right, while #1..#19 sit in the center
    const sightings = Array.from({ length: 25 }, (_, i) => ({
      comName: `Species ${i + 1}`,
      x: i < 19 ? 200 + (i % 6) * 40 : 700,
      y: i < 19 ? 160 + Math.floor(i / 6) * 40 : 40,
      isHotspot: false,
    }));

    const out = renderDisplayPng({
      baseMapRgba,
      viewport: vp,
      sightings,
      config: {
        titleCity: 'Santa Cruz',
        titleSubtitle: 'Recent Bird Sightings',
        sightingsMode: 'all',
        keyPosition: 'auto',
      },
      meta: { source: 'live', back: 7, sightingsMode: 'all' },
    });

    assert.equal(out.speciesCount, 25);
    assert.equal(out.displayedSpeciesCount, 19);
    assert.equal(out.sightingCount, 25);
    assert.equal(out.plottedSightingCount, 19);
    // Top-right only held overflow species #20..#25, so auto-placement keeps top-right
    assert.equal(out.keyPositionUsed, 'top-right');
    assert.ok(out.byteLength < 90000);
  });

  it('parses sightingsMode from query params with sensible subtitle defaults', () => {
    const allCfg = parseConfigFromQuery({ sightingsMode: 'all', showLifers: '0' }, {});
    assert.equal(allCfg.sightingsMode, 'all');
    assert.equal(allCfg.showLifers, false);
    assert.equal(allCfg.titleSubtitle, 'Recent Bird Sightings');

    const invalidCfg = parseConfigFromQuery({ sightingsMode: 'unknown' }, {});
    assert.equal(invalidCfg.sightingsMode, 'notable');
    assert.equal(invalidCfg.showLifers, true);
    assert.equal(invalidCfg.titleSubtitle, 'Rare Bird Sightings');
  });

  it('matches life list species via me-api compact index and renders lifer stars cleanly', async () => {
    const index = buildCompactLifeListIndex({
      count: 3,
      updatedAt: '2026-12-20T00:00:00Z',
      scientific: ['calypte anna', 'tyrannus melancholicus'],
      common: ['palm warbler'],
      ebirdCodes: ['acowoo'],
    });

    assert.equal(index.match({ speciesCode: 'acowoo', comName: 'Acorn Woodpecker' }), true);
    assert.equal(index.match({ sciName: 'Calypte anna (subspecies)', comName: "Anna's Hummingbird" }), true);
    assert.equal(index.match({ comName: 'Palm Warbler (Western)' }), true);
    assert.equal(index.match({ speciesCode: 'tufduc', sciName: 'Aythya fuligula', comName: 'Tufted Duck' }), false);

    // Verify fetchMeLifeList hits /v1/birding/lifelist?format=compact with Bearer token
    let seenAuth = null;
    let seenUrl = null;
    const mockMe = http.createServer((req, res) => {
      seenAuth = req.headers.authorization;
      seenUrl = req.url;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          count: 1,
          updatedAt: '2026-12-23T00:00:00Z',
          scientific: ['tyrannus melancholicus'],
          common: ['tropical kingbird'],
          ebirdCodes: ['trokin'],
        })
      );
    });
    await new Promise((r) => mockMe.listen(0, '127.0.0.1', r));
    try {
      clearLifeListCache();
      const port = mockMe.address().port;
      const fetched = await fetchMeLifeList({
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'test-token-123',
        forceRefresh: true,
      });
      assert.equal(seenUrl, '/v1/birding/lifelist?format=compact');
      assert.equal(seenAuth, 'Bearer test-token-123');
      assert.equal(fetched.active, true);
      assert.equal(fetched.match({ comName: 'Tropical Kingbird' }), true);
      assert.equal(fetched.match({ comName: 'Tufted Duck' }), false);
    } finally {
      clearLifeListCache();
      await new Promise((r) => mockMe.close(r));
    }

    // Verify display renderer stars lifers on Species Key & map pins
    const vp = computeViewport({ lat: 36.9803, lng: -122.018, zoom: 12.87 });
    const baseMapRgba = new Uint8ClampedArray(800 * 480 * 4).fill(255);
    const sightings = [
      { comName: 'Tropical Kingbird', x: 300, y: 200, isHotspot: true, isLifer: false },
      { comName: 'Tufted Duck', x: 420, y: 260, isHotspot: false, isLifer: true },
    ];
    const out = renderDisplayPng({
      baseMapRgba,
      viewport: vp,
      sightings,
      config: { titleCity: 'Santa Cruz', titleSubtitle: 'Rare Bird Sightings' },
      meta: { source: 'live', back: 7, lifeListActive: true },
    });
    assert.equal(out.liferCount, 1);
    assert.equal(out.birdKey[0].isLifer, false);
    assert.equal(out.birdKey[1].isLifer, true);
    assert.equal(out.pngBuffer[24], 2);
    assert.equal(out.pngBuffer[25], 0);
    assert.ok(out.byteLength < 90000);
  });
});

describe('bedtime smart refresh calculation', () => {
  it('sleeps until wake hour when polling during bedtime', () => {
    // 23:00 UTC with bedtimeStart=22, bedtimeEnd=6 -> 7 hours = 25200 sec
    const now = new Date('2026-12-18T23:00:00Z');
    const sec = computeSmartRefreshRateSec(
      { refreshRateSec: 7200, bedtimeStart: 22, bedtimeEnd: 6, timezone: 'UTC' },
      now
    );
    assert.equal(sec, 7 * 3600);
  });

  it('uses normal refresh interval during daytime', () => {
    const now = new Date('2026-12-18T14:00:00Z');
    const sec = computeSmartRefreshRateSec(
      { refreshRateSec: 7200, bedtimeStart: 22, bedtimeEnd: 6, timezone: 'UTC' },
      now
    );
    assert.equal(sec, 7200);
  });
});

describe('Store & Express API endpoints', () => {
  let tmpDir;
  let server;
  let baseUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rare-birds-test-'));
    process.env.DATA_DIR = tmpDir;
    const store = new Store();
    const app = createApp(store);
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves healthcheck and seeds default Santa Cruz profile', async () => {
    const h = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(h.status, 'ok');

    const profiles = await fetch(`${baseUrl}/api/profiles`).then((r) => r.json());
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].id, 'santa-cruz');
    assert.equal(profiles[0].sightingsMode, 'notable');
    assert.equal(profiles[0].showLifers, true);
    assert.equal(profiles[0].ebirdApiKey, undefined);
  });

  it('supports profile CRUD without leaking custom eBird API keys', async () => {
    const created = await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Monterey Bay',
        titleCity: 'Monterey',
        lat: 36.6002,
        lng: -121.8947,
        zoom: 12.5,
        sightingsMode: 'all',
        showLifers: false,
        ebirdApiKey: 'super-secret-key',
      }),
    }).then((r) => r.json());

    assert.equal(created.id, 'monterey-bay');
    assert.equal(created.sightingsMode, 'all');
    assert.equal(created.showLifers, false);
    assert.equal(created.hasCustomEbirdKey, true);
    assert.equal(created.ebirdApiKey, undefined);

    const updated = await fetch(`${baseUrl}/api/profiles/monterey-bay`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sightingsMode: 'notable', showLifers: true }),
    }).then((r) => r.json());
    assert.equal(updated.sightingsMode, 'notable');
    assert.equal(updated.showLifers, true);

    const del = await fetch(`${baseUrl}/api/profiles/monterey-bay`, { method: 'DELETE' });
    assert.equal(del.status, 200);
  });

  it('handles TRMNL BYOS /api/setup and device profile assignment', async () => {
    const setup = await fetch(`${baseUrl}/api/setup`, {
      headers: {
        ID: 'AA:BB:CC:DD:EE:FF',
        'FW-Version': '1.6.4',
        'Battery-Voltage': '4.12',
        RSSI: '-58',
      },
    }).then((r) => r.json());

    assert.equal(setup.status, 200);
    assert.ok(setup.api_key);
    assert.ok(setup.image_url.includes('/api/render/santa-cruz.png'));

    const devices = await fetch(`${baseUrl}/api/devices`).then((r) => r.json());
    assert.equal(devices.length, 1);
    assert.equal(devices[0].mac, 'AA:BB:CC:DD:EE:FF');
    assert.equal(devices[0].fwVersion, '1.6.4');
  });
});
