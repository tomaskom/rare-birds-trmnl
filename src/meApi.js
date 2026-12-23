'use strict';

const CACHE_TTL_MS = Math.max(30, Number(process.env.ME_API_CACHE_TTL_SEC || 300)) * 1000;
const USER_AGENT = 'rare-birds-trmnl/1.0 (+https://github.com/tomaskom/rare-birds-trmnl)';

let cachedIndex = null;
let cachedAt = 0;
let cachedKey = '';
let lastError = null;

function normalizeScientificBinomial(raw) {
  const s = String(raw || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .trim()
    .toLowerCase();
  if (!s) return '';
  if (s.includes(' x ') || s.includes('/') || s.endsWith(' sp.') || s.includes(' sp. ')) {
    return '';
  }
  const parts = s.split(/\s+/).filter(Boolean);
  return parts.length >= 2 ? `${parts[0]} ${parts[1]}` : '';
}

function normalizeCommonName(raw) {
  return String(raw || '')
    .replace(/\([^)]*\)/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildCompactLifeListIndex(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const sciSet = new Set((payload.scientific || []).map((s) => normalizeScientificBinomial(s)).filter(Boolean));
  const comSet = new Set((payload.common || []).map((s) => normalizeCommonName(s)).filter(Boolean));
  const codeSet = new Set((payload.ebirdCodes || []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));

  return {
    active: true,
    count: Number(payload.count) || Math.max(sciSet.size, comSet.size, codeSet.size),
    updatedAt: payload.updatedAt || null,
    match(sp) {
      if (!sp) return false;
      const code = String(sp.speciesCode || sp.ebirdCode || '').trim().toLowerCase();
      if (code && codeSet.has(code)) return true;
      const sci = normalizeScientificBinomial(sp.sciName || sp.scientificName);
      if (sci && sciSet.has(sci)) return true;
      const com = normalizeCommonName(sp.comName || sp.commonName);
      if (com && comSet.has(com)) return true;
      return false;
    },
  };
}

function clearLifeListCache() {
  cachedIndex = null;
  cachedAt = 0;
  cachedKey = '';
  lastError = null;
}

function getLastMeApiError() {
  return lastError;
}

/**
 * Fetch personal birding life list from me-api (`GET /v1/birding/lifelist?format=compact`).
 * Returns null gracefully if ME_API_URL is not configured.
 */
async function fetchMeLifeList(options = {}) {
  const baseUrl = String(options.baseUrl ?? process.env.ME_API_URL ?? '').trim().replace(/\/+$/, '');
  const token = String(options.token ?? process.env.ME_API_TOKEN ?? '').trim();
  if (!baseUrl) {
    lastError = null;
    return null;
  }

  const key = `${baseUrl}|${token.slice(-6)}`;
  const now = Date.now();
  if (!options.forceRefresh && cachedIndex && cachedKey === key && now - cachedAt < CACHE_TTL_MS) {
    return cachedIndex;
  }

  try {
    const headers = {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${baseUrl}/v1/birding/lifelist?format=compact`, {
      headers,
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw new Error(`me-api HTTP ${res.status}`);
    const payload = await res.json();
    cachedIndex = buildCompactLifeListIndex(payload);
    cachedAt = now;
    cachedKey = key;
    lastError = null;
    return cachedIndex;
  } catch (err) {
    lastError = err && err.message ? err.message : 'me-api unreachable';
    // Fall back to stale cache if me-api is temporarily unreachable
    return cachedKey === key ? cachedIndex : null;
  }
}

module.exports = {
  normalizeScientificBinomial,
  normalizeCommonName,
  buildCompactLifeListIndex,
  clearLifeListCache,
  getLastMeApiError,
  fetchMeLifeList,
};
