'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { clamp } = require('./geo');

const DEFAULT_PROFILE = {
  id: 'santa-cruz',
  name: 'Santa Cruz (Default)',
  titleCity: 'Santa Cruz',
  titleSubtitle: 'Rare Bird Sightings',
  lat: 36.99387,
  lng: -122.02153,
  zoom: 11.95,
  back: 7,
  distKm: null,
  sightingsMode: 'notable',
  showLifers: true,
  hotspot: false,
  maxSightings: 40,
  roadDetail: 'standard',
  showParks: true,
  showWaterEdge: false,
  styleCityParks: 'hatch',
  styleStateParks: 'hatch-wide',
  styleNationalParks: 'crosshatch',
  styleWetlands: 'stipple',
  styleWater: 'solid',
  keyPosition: 'auto',
  timezone: 'America/Los_Angeles',
  refreshRateSec: 7200,
  bedtimeStart: 22,
  bedtimeEnd: 6,
  ebirdApiKey: '',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function getDataDir() {
  const dir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function normalizeMac(mac) {
  return String(mac || '')
    .trim()
    .toUpperCase();
}

function sanitizeProfileInput(input, existing = null) {
  const base = existing || DEFAULT_PROFILE;
  const lat = Number(input.lat ?? base.lat);
  const lng = Number(input.lng ?? base.lng);
  const zoom = Number(input.zoom ?? base.zoom);

  if (!Number.isFinite(lat) || lat < -82 || lat > 82) {
    throw new Error('Latitude must be a number between -82 and 82');
  }
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw new Error('Longitude must be a number between -180 and 180');
  }

  const roadDetail = ['minimal', 'standard', 'detailed'].includes(input.roadDetail)
    ? input.roadDetail
    : base.roadDetail;

  let distKm = base.distKm;
  if (input.distKm === '' || input.distKm === null) {
    distKm = null;
  } else if (input.distKm !== undefined) {
    const parsed = Number(input.distKm);
    distKm = Number.isFinite(parsed) && parsed > 0 ? clamp(Math.round(parsed), 1, 50) : null;
  }

  let ebirdApiKey = existing ? existing.ebirdApiKey || '' : '';
  if (input.clearEbirdApiKey) {
    ebirdApiKey = '';
  } else if (typeof input.ebirdApiKey === 'string' && input.ebirdApiKey.trim().length > 0) {
    ebirdApiKey = input.ebirdApiKey.trim();
  }

  const parseHour = (val, fallback) => {
    if (val === '' || val === null) return null;
    if (val === undefined) return fallback;
    const n = Number(val);
    return Number.isInteger(n) && n >= 0 && n <= 23 ? n : fallback;
  };

  const fillStyles = ['none', 'hatch', 'hatch-wide', 'crosshatch', 'stipple', 'solid'];
  const waterStyles = ['solid', 'waves', 'stipple', 'none'];
  const keyPositions = ['auto', 'top-right', 'bottom-left', 'bottom-right'];
  const sightingsModes = ['notable', 'all'];
  const pickStyle = (val, list, fb) => (list.includes(val) ? val : fb);

  return {
    id: existing ? existing.id : slugify(input.id || input.name || input.titleCity) || `map-${Date.now().toString(36)}`,
    name: String(input.name ?? input.titleCity ?? base.name).trim().slice(0, 80) || 'Untitled Map',
    titleCity: String(input.titleCity ?? base.titleCity).trim().slice(0, 60),
    titleSubtitle: String(input.titleSubtitle ?? base.titleSubtitle).trim().slice(0, 60),
    lat: Number(lat.toFixed(5)),
    lng: Number(lng.toFixed(5)),
    zoom: Number(clamp(Number.isFinite(zoom) ? zoom : 12.85, 7, 16).toFixed(2)),
    back: clamp(Math.round(Number(input.back ?? base.back) || 7), 1, 30),
    distKm,
    sightingsMode: pickStyle(input.sightingsMode, sightingsModes, base.sightingsMode || 'notable'),
    showLifers: input.showLifers !== undefined ? Boolean(input.showLifers) : base.showLifers !== false,
    hotspot: input.hotspot !== undefined ? Boolean(input.hotspot) : Boolean(base.hotspot),
    maxSightings: clamp(Math.round(Number(input.maxSightings ?? base.maxSightings) || 40), 1, 60),
    roadDetail,
    showParks: input.showParks !== undefined ? Boolean(input.showParks) : Boolean(base.showParks),
    showWaterEdge: input.showWaterEdge !== undefined ? Boolean(input.showWaterEdge) : Boolean(base.showWaterEdge),
    styleCityParks: pickStyle(input.styleCityParks, fillStyles, base.styleCityParks || 'hatch'),
    styleStateParks: pickStyle(input.styleStateParks, fillStyles, base.styleStateParks || 'hatch-wide'),
    styleNationalParks: pickStyle(input.styleNationalParks, fillStyles, base.styleNationalParks || 'crosshatch'),
    styleWetlands: pickStyle(input.styleWetlands, fillStyles, base.styleWetlands || 'stipple'),
    styleWater: pickStyle(input.styleWater, waterStyles, base.styleWater || 'solid'),
    keyPosition: pickStyle(input.keyPosition, keyPositions, base.keyPosition || 'auto'),
    timezone: String(input.timezone ?? base.timezone).trim() || 'America/Los_Angeles',
    refreshRateSec: clamp(Math.round(Number(input.refreshRateSec ?? base.refreshRateSec) || 7200), 300, 86400),
    bedtimeStart: parseHour(input.bedtimeStart, base.bedtimeStart),
    bedtimeEnd: parseHour(input.bedtimeEnd, base.bedtimeEnd),
    ebirdApiKey,
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function toPublicProfile(profile) {
  const { ebirdApiKey, ...rest } = profile;
  return {
    ...rest,
    sightingsMode: profile.sightingsMode === 'all' ? 'all' : 'notable',
    showLifers: profile.showLifers !== false,
    hasCustomEbirdKey: Boolean(ebirdApiKey && ebirdApiKey.trim().length > 0),
  };
}

class Store {
  constructor() {
    this.dataDir = getDataDir();
    this.profilesPath = path.join(this.dataDir, 'profiles.json');
    this.devicesPath = path.join(this.dataDir, 'devices.json');
    this.profiles = this._loadProfiles();
    this.devices = this._loadDevices();
  }

  _loadProfiles() {
    const data = readJsonFile(this.profilesPath, null);
    if (Array.isArray(data) && data.length > 0) {
      return data;
    }
    const seeded = [{ ...DEFAULT_PROFILE }];
    writeJsonAtomic(this.profilesPath, seeded);
    return seeded;
  }

  _loadDevices() {
    const data = readJsonFile(this.devicesPath, null);
    if (Array.isArray(data)) return data;
    writeJsonAtomic(this.devicesPath, []);
    return [];
  }

  _saveProfiles() {
    writeJsonAtomic(this.profilesPath, this.profiles);
  }

  _saveDevices() {
    writeJsonAtomic(this.devicesPath, this.devices);
  }

  listProfiles() {
    return this.profiles.map(toPublicProfile);
  }

  getProfileRaw(id) {
    return this.profiles.find((p) => p.id === id) || null;
  }

  getDefaultProfileRaw() {
    return this.profiles[0] || DEFAULT_PROFILE;
  }

  createProfile(input) {
    const profile = sanitizeProfileInput(input, null);
    let candidateId = profile.id;
    let suffix = 2;
    while (this.profiles.some((p) => p.id === candidateId)) {
      candidateId = `${profile.id}-${suffix++}`;
    }
    profile.id = candidateId;
    this.profiles.push(profile);
    this._saveProfiles();
    return toPublicProfile(profile);
  }

  updateProfile(id, input) {
    const idx = this.profiles.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    const updated = sanitizeProfileInput(input, this.profiles[idx]);
    this.profiles[idx] = updated;
    this._saveProfiles();
    return toPublicProfile(updated);
  }

  deleteProfile(id) {
    if (this.profiles.length <= 1) {
      throw new Error('Cannot delete the last remaining profile');
    }
    const idx = this.profiles.findIndex((p) => p.id === id);
    if (idx === -1) return false;
    this.profiles.splice(idx, 1);
    this._saveProfiles();

    // Reassign any BYOS devices pointing to deleted profile
    const fallbackId = this.profiles[0].id;
    let devicesChanged = false;
    for (const d of this.devices) {
      if (d.profileId === id) {
        d.profileId = fallbackId;
        devicesChanged = true;
      }
    }
    if (devicesChanged) this._saveDevices();
    return true;
  }

  // --- BYOS TRMNL Devices ---

  listDevices() {
    return this.devices.map((d) => ({
      mac: d.mac,
      friendlyId: d.friendlyId,
      name: d.name,
      profileId: d.profileId,
      batteryVoltage: d.batteryVoltage ?? null,
      rssi: d.rssi ?? null,
      fwVersion: d.fwVersion ?? null,
      lastSeenAt: d.lastSeenAt ?? null,
      createdAt: d.createdAt,
    }));
  }

  getDeviceByMac(mac) {
    const norm = normalizeMac(mac);
    if (!norm) return null;
    return this.devices.find((d) => d.mac === norm) || null;
  }

  getDeviceByApiKey(apiKey) {
    if (!apiKey) return null;
    return this.devices.find((d) => d.apiKey === apiKey) || null;
  }

  registerOrGetDevice(mac, meta = {}) {
    const norm = normalizeMac(mac) || `ANON-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    let device = this.getDeviceByMac(norm);
    if (!device) {
      const friendlyId = `BIRD${String(this.devices.length + 1).padStart(2, '0')}`;
      device = {
        mac: norm,
        friendlyId,
        name: `TRMNL OG (${norm.slice(-5)})`,
        apiKey: crypto.randomBytes(16).toString('hex'),
        profileId: this.getDefaultProfileRaw().id,
        batteryVoltage: meta.batteryVoltage ?? null,
        rssi: meta.rssi ?? null,
        fwVersion: meta.fwVersion ?? null,
        lastSeenAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      };
      this.devices.push(device);
      this._saveDevices();
    } else {
      this.recordDeviceTelemetry(device.mac, meta);
    }
    return device;
  }

  recordDeviceTelemetry(mac, meta = {}) {
    const device = this.getDeviceByMac(mac);
    if (!device) return null;
    if (meta.batteryVoltage !== undefined && meta.batteryVoltage !== null) {
      device.batteryVoltage = meta.batteryVoltage;
    }
    if (meta.rssi !== undefined && meta.rssi !== null) {
      device.rssi = meta.rssi;
    }
    if (meta.fwVersion) {
      device.fwVersion = String(meta.fwVersion);
    }
    device.lastSeenAt = new Date().toISOString();
    this._saveDevices();
    return device;
  }

  updateDevice(mac, patch = {}) {
    const device = this.getDeviceByMac(mac);
    if (!device) return null;
    if (patch.name !== undefined) {
      device.name = String(patch.name).trim().slice(0, 60) || device.name;
    }
    if (patch.profileId !== undefined) {
      if (!this.getProfileRaw(patch.profileId)) {
        throw new Error(`Unknown profile: ${patch.profileId}`);
      }
      device.profileId = patch.profileId;
    }
    this._saveDevices();
    return device;
  }

  deleteDevice(mac) {
    const norm = normalizeMac(mac);
    const idx = this.devices.findIndex((d) => d.mac === norm);
    if (idx === -1) return false;
    this.devices.splice(idx, 1);
    this._saveDevices();
    return true;
  }
}

module.exports = {
  Store,
  DEFAULT_PROFILE,
  toPublicProfile,
};
