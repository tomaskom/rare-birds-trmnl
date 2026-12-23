'use strict';

require('dotenv').config();

const path = require('path');
const express = require('express');
const { Store } = require('./store');
const {
  parseConfigFromQuery,
  computeSmartRefreshRateSec,
  renderForConfig,
} = require('./renderPipeline');

const PORT = Number(process.env.PORT || 3000);
const USER_AGENT = 'rare-birds-trmnl/1.0 (+https://github.com/tomaskom/rare-birds-trmnl)';

function getPublicBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '');
  }
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function createApp(store = new Store()) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Healthcheck for Railway
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'rare-birds-trmnl' });
  });

  // Server capabilities & base URL for the configurator UI
  app.get('/api/config-info', (req, res) => {
    const key = (process.env.EBIRD_API_KEY || '').trim();
    const meApiUrl = (process.env.ME_API_URL || '').trim();
    res.json({
      hasServerEbirdKey: Boolean(key && key !== 'your_ebird_api_key_here'),
      hasMeApi: Boolean(meApiUrl),
      publicBaseUrl: getPublicBaseUrl(req),
      display: { width: 800, height: 480, bitDepth: 2, maxBytes: 90000 },
    });
  });

  // ---------------------------------------------------------------------------
  // Geocode search proxy (Nominatim + Photon with park/monument abbreviation support)
  // ---------------------------------------------------------------------------
  function normalizeGeocodeQuery(raw) {
    return String(raw || '')
      .trim()
      .replace(/\bnat['’]?l\.?\b/gi, 'National')
      .replace(/\bmon\.?\b/gi, 'Monument')
      .replace(/\bmt\.?\b/gi, 'Mount')
      .replace(/\bnp\b/gi, 'National Park')
      .replace(/\bnm\b/gi, 'National Monument')
      .replace(/\bnf\b/gi, 'National Forest')
      .replace(/\bnwr\b/gi, 'National Wildlife Refuge')
      .replace(/\bsp\b/gi, 'State Park')
      .replace(/\bsb\b/gi, 'State Beach')
      .replace(/\brec\.?\s+area\b/gi, 'Recreation Area')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function formatPlaceTag(cls, type) {
    const t = `${cls || ''}:${type || ''}`.toLowerCase();
    if (t.includes('national_park')) return 'National Park';
    if (t.includes('nature_reserve') || t.includes('protected_area')) return 'Park / Reserve';
    if (t.includes('forest') || t.includes('wood')) return 'Forest';
    if (t.includes('park') || t.includes('garden')) return 'Park';
    if (t.includes('wetland') || t.includes('marsh')) return 'Wetland';
    if (t.includes('water') || t.includes('bay') || t.includes('lake') || t.includes('river')) return 'Water';
    if (t.includes('monument')) return 'Monument';
    if (t.includes('city') || t.includes('town') || t.includes('village')) return 'City';
    if (t.includes('county')) return 'County';
    return type ? String(type).replace(/_/g, ' ') : '';
  }

  app.get('/api/geocode', async (req, res) => {
    const rawQ = String(req.query.q || '').trim();
    if (rawQ.length < 2) {
      return res.status(400).json({ error: 'Query must be at least 2 characters' });
    }
    const q = normalizeGeocodeQuery(rawQ);
    const biasLat = Number(req.query.lat);
    const biasLng = Number(req.query.lng);
    const hasBias = Number.isFinite(biasLat) && Number.isFinite(biasLng);

    try {
      const nomUrl = `https://nominatim.openstreetmap.org/search?format=json&limit=5&addressdetails=1&q=${encodeURIComponent(q)}`;
      let photonUrl = `https://photon.komoot.io/api/?limit=6&q=${encodeURIComponent(q)}`;
      if (hasBias) {
        photonUrl += `&lat=${biasLat.toFixed(4)}&lon=${biasLng.toFixed(4)}`;
      }

      const [nomRes, photonRes] = await Promise.allSettled([
        fetch(nomUrl, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(7000),
        }).then((r) => (r.ok ? r.json() : [])),
        fetch(photonUrl, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(7000),
        }).then((r) => (r.ok ? r.json() : { features: [] })),
      ]);

      const merged = [];
      const seen = new Set();

      const addResult = (item) => {
        if (!Number.isFinite(item.lat) || !Number.isFinite(item.lng)) return;
        const key = `${item.shortName.toLowerCase()}|${item.lat.toFixed(2)}|${item.lng.toFixed(2)}`;
        if (seen.has(key)) return;
        seen.add(key);
        merged.push(item);
      };

      if (nomRes.status === 'fulfilled' && Array.isArray(nomRes.value)) {
        for (const it of nomRes.value) {
          const bbox =
            Array.isArray(it.boundingbox) && it.boundingbox.length === 4
              ? [
                  Number(it.boundingbox[0]), // south
                  Number(it.boundingbox[2]), // west
                  Number(it.boundingbox[1]), // north
                  Number(it.boundingbox[3]), // east
                ]
              : null;
          addResult({
            displayName: it.display_name,
            shortName: (it.name || it.display_name.split(',')[0] || '').trim(),
            tag: formatPlaceTag(it.class, it.type),
            lat: Number(it.lat),
            lng: Number(it.lon),
            bbox,
          });
        }
      }

      if (photonRes.status === 'fulfilled' && Array.isArray(photonRes.value?.features)) {
        for (const f of photonRes.value.features) {
          const p = f.properties || {};
          const coords = f.geometry?.coordinates || [];
          const shortName = String(p.name || p.city || p.county || '').trim();
          if (!shortName) continue;
          const displayParts = [shortName, p.city !== shortName ? p.city : null, p.county, p.state, p.country].filter(Boolean);
          // Photon extent is [west, north, east, south]
          const ext = Array.isArray(p.extent) && p.extent.length === 4 ? p.extent : null;
          const bbox = ext ? [Number(ext[3]), Number(ext[0]), Number(ext[1]), Number(ext[2])] : null;
          addResult({
            displayName: displayParts.join(', '),
            shortName,
            tag: formatPlaceTag(p.osm_key, p.osm_value),
            lat: Number(coords[1]),
            lng: Number(coords[0]),
            bbox,
          });
        }
      }

      res.json(merged.slice(0, 6));
    } catch (err) {
      res.status(502).json({ error: 'Geocoding failed', detail: err.message });
    }
  });

  // ---------------------------------------------------------------------------
  // Profile CRUD API
  // ---------------------------------------------------------------------------
  app.get('/api/profiles', (_req, res) => {
    res.json(store.listProfiles());
  });

  app.post('/api/profiles', (req, res) => {
    try {
      const created = store.createProfile(req.body || {});
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.put('/api/profiles/:id', (req, res) => {
    try {
      const updated = store.updateProfile(req.params.id, req.body || {});
      if (!updated) return res.status(404).json({ error: 'Profile not found' });
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/profiles/:id', (req, res) => {
    try {
      const ok = store.deleteProfile(req.params.id);
      if (!ok) return res.status(404).json({ error: 'Profile not found' });
      res.json({ deleted: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---------------------------------------------------------------------------
  // BYOS Device Management API
  // ---------------------------------------------------------------------------
  app.get('/api/devices', (_req, res) => {
    res.json(store.listDevices());
  });

  app.put('/api/devices/:mac', (req, res) => {
    try {
      const updated = store.updateDevice(req.params.mac, req.body || {});
      if (!updated) return res.status(404).json({ error: 'Device not found' });
      res.json({
        mac: updated.mac,
        friendlyId: updated.friendlyId,
        name: updated.name,
        profileId: updated.profileId,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/devices/:mac', (req, res) => {
    const ok = store.deleteDevice(req.params.mac);
    if (!ok) return res.status(404).json({ error: 'Device not found' });
    res.json({ deleted: true });
  });

  // ---------------------------------------------------------------------------
  // 2-Bit 800x480 PNG Render Endpoints (Alias Plugin, BYOS, Stateless, Preview)
  // ---------------------------------------------------------------------------
  const sendRenderedPng = (res, result) => {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Length', String(result.byteLength));
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader(
      'X-Render-Meta',
      JSON.stringify({
        width: result.width,
        height: result.height,
        byteLength: result.byteLength,
        speciesCount: result.speciesCount,
        displayedSpeciesCount: result.displayedSpeciesCount,
        sightingCount: result.sightingCount,
        plottedSightingCount: result.plottedSightingCount,
        liferCount: result.liferCount,
        lifeListActive: result.lifeListActive,
        lifeListCount: result.lifeListCount,
        lifeListError: result.lifeListError,
        sightingsMode: result.sightingsMode,
        distKm: result.distKm,
        groundWidthKm: Number(result.viewport.groundWidthKm.toFixed(1)),
        groundHeightKm: Number(result.viewport.groundHeightKm.toFixed(1)),
        source: result.source,
        warning: result.warning,
        hash: result.contentHash,
      })
    );
    res.send(result.pngBuffer);
  };

  // Live preview (supports query overrides + optional profileId for using its stored eBird key)
  app.get('/api/preview.png', async (req, res) => {
    try {
      const baseProfile = req.query.profileId
        ? store.getProfileRaw(String(req.query.profileId)) || store.getDefaultProfileRaw()
        : store.getDefaultProfileRaw();
      const config = parseConfigFromQuery(req.query, baseProfile);
      const result = await renderForConfig(config);
      sendRenderedPng(res, result);
    } catch (err) {
      console.error('Preview render failed:', err);
      res.status(500).json({ error: 'Failed to render preview', detail: err.message });
    }
  });

  // Stateless 2-bit PNG render (zero DB needed!)
  app.get('/api/render.png', async (req, res) => {
    try {
      const config = parseConfigFromQuery(req.query, {});
      const result = await renderForConfig(config);
      sendRenderedPng(res, result);
    } catch (err) {
      console.error('Stateless render failed:', err);
      res.status(500).json({ error: 'Failed to render map', detail: err.message });
    }
  });

  // Saved profile 2-bit PNG render (TRMNL Alias plugin / BYOS image_url)
  app.get('/api/render/:profileId.png', async (req, res) => {
    try {
      const profile = store.getProfileRaw(req.params.profileId);
      if (!profile) {
        return res.status(404).json({ error: `Profile not found: ${req.params.profileId}` });
      }
      const config = { ...profile, sample: req.query.sample === '1' || req.query.sample === 'true' };
      const result = await renderForConfig(config);
      sendRenderedPng(res, result);
    } catch (err) {
      console.error(`Render failed for profile ${req.params.profileId}:`, err);
      res.status(500).json({ error: 'Failed to render map', detail: err.message });
    }
  });

  // ---------------------------------------------------------------------------
  // TRMNL Cloud Integration (Redirect Plugin & Polling Plugin)
  // ---------------------------------------------------------------------------
  app.get('/api/trmnl/redirect/:profileId', async (req, res) => {
    try {
      const profile = store.getProfileRaw(req.params.profileId);
      if (!profile) {
        return res.status(404).json({ error: `Profile not found: ${req.params.profileId}` });
      }
      const result = await renderForConfig(profile);
      const baseUrl = getPublicBaseUrl(req);
      const filename = `rare-birds-${profile.id}-${result.contentHash}.png`;
      res.json({
        filename,
        url: `${baseUrl}/api/render/${encodeURIComponent(profile.id)}.png?v=${result.contentHash}`,
        refresh_rate: profile.refreshRateSec || 7200,
      });
    } catch (err) {
      console.error('TRMNL redirect error:', err);
      res.status(500).json({ error: 'Failed to prepare TRMNL redirect', detail: err.message });
    }
  });

  // Stateless TRMNL Redirect plugin endpoint
  app.get('/api/trmnl/redirect', async (req, res) => {
    try {
      const config = parseConfigFromQuery(req.query, {});
      const result = await renderForConfig(config);
      const baseUrl = getPublicBaseUrl(req);
      const qs = new URLSearchParams(req.query);
      qs.set('v', result.contentHash);
      res.json({
        filename: `rare-birds-${result.contentHash}.png`,
        url: `${baseUrl}/api/render.png?${qs.toString()}`,
        refresh_rate: config.refreshRateSec || 7200,
      });
    } catch (err) {
      console.error('Stateless TRMNL redirect error:', err);
      res.status(500).json({ error: 'Failed to prepare TRMNL redirect', detail: err.message });
    }
  });

  // Optional TRMNL Private Plugin JSON payload (if using Liquid Polling instead of Redirect)
  app.get('/api/trmnl/plugin/:profileId', async (req, res) => {
    try {
      const profile = store.getProfileRaw(req.params.profileId);
      if (!profile) {
        return res.status(404).json({ error: `Profile not found: ${req.params.profileId}` });
      }
      const result = await renderForConfig(profile);
      const baseUrl = getPublicBaseUrl(req);
      res.json({
        profileId: profile.id,
        titleCity: profile.titleCity,
        titleSubtitle: profile.titleSubtitle,
        sightingsMode: profile.sightingsMode === 'all' ? 'all' : 'notable',
        image_url: `${baseUrl}/api/render/${encodeURIComponent(profile.id)}.png?v=${result.contentHash}`,
        species_count: result.speciesCount,
        sighting_count: result.sightingCount,
        lifer_count: result.liferCount,
        life_list_active: result.lifeListActive,
        bird_key: result.birdKey,
        updated: result.fetchedAt.toISOString(),
      });
    } catch (err) {
      console.error('TRMNL plugin payload error:', err);
      res.status(500).json({ error: 'Failed to fetch plugin data', detail: err.message });
    }
  });

  // ---------------------------------------------------------------------------
  // TRMNL BYOS (Self-Hosted Firmware Protocol: /api/setup, /api/display, /api/log)
  // ---------------------------------------------------------------------------
  app.get('/api/setup', (req, res) => {
    const mac = req.headers['id'] || req.query.id || '';
    const fwVersion = req.headers['fw-version'] || null;
    const batteryVoltage = req.headers['battery-voltage'] ? Number(req.headers['battery-voltage']) : null;
    const rssi = req.headers['rssi'] ? Number(req.headers['rssi']) : null;

    const device = store.registerOrGetDevice(mac, { fwVersion, batteryVoltage, rssi });
    const baseUrl = getPublicBaseUrl(req);

    res.json({
      status: 200,
      api_key: device.apiKey,
      friendly_id: device.friendlyId,
      image_url: `${baseUrl}/api/render/${encodeURIComponent(device.profileId)}.png`,
      filename: `setup-${device.profileId}.png`,
      message: `Connected to Rare Birds TRMNL (${device.friendlyId})`,
    });
  });

  app.get('/api/display', async (req, res) => {
    try {
      const mac = req.headers['id'] || '';
      const accessToken = req.headers['access-token'] || '';
      const fwVersion = req.headers['fw-version'] || null;
      const batteryVoltage = req.headers['battery-voltage'] ? Number(req.headers['battery-voltage']) : null;
      const rssi = req.headers['rssi'] ? Number(req.headers['rssi']) : null;

      let device = store.getDeviceByMac(mac) || store.getDeviceByApiKey(accessToken);
      if (!device) {
        // Auto-register so a stock TRMNL OG works seamlessly on first poll
        device = store.registerOrGetDevice(mac, { fwVersion, batteryVoltage, rssi });
      } else {
        store.recordDeviceTelemetry(device.mac, { fwVersion, batteryVoltage, rssi });
      }

      const profile = store.getProfileRaw(device.profileId) || store.getDefaultProfileRaw();
      const result = await renderForConfig(profile);
      const baseUrl = getPublicBaseUrl(req);
      const refreshRate = computeSmartRefreshRateSec(profile);

      res.json({
        status: 0,
        image_url: `${baseUrl}/api/render/${encodeURIComponent(profile.id)}.png?v=${result.contentHash}`,
        filename: `rare-birds-${profile.id}-${result.contentHash}.png`,
        refresh_rate: refreshRate,
        reset_firmware: false,
        update_firmware: false,
        firmware_url: null,
        special_function: 'none',
      });
    } catch (err) {
      console.error('BYOS /api/display error:', err);
      res.status(500).json({
        status: 500,
        error: 'Failed to generate display image',
        refresh_rate: 900,
      });
    }
  });

  app.post('/api/log', (_req, res) => {
    res.status(204).end();
  });

  return app;
}

if (require.main === module) {
  const app = createApp();
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Rare Birds TRMNL server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = (signal) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(() => process.exit(0));
    // Force exit if keep-alive sockets linger past 5s
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { createApp };
