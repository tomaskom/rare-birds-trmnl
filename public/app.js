'use strict';

(() => {
  const EARTH_RADIUS = 6378137.0;
  const WORLD_METERS = 2 * Math.PI * EARTH_RADIUS;
  const DEG_TO_RAD = Math.PI / 180;
  const RAD_TO_DEG = 180 / Math.PI;

  let configInfo = { hasServerEbirdKey: false, hasMeApi: false, publicBaseUrl: window.location.origin };
  let profiles = [];
  let activeProfileId = null;
  let clearKeyRequested = false;
  let previewTimer = null;
  let previewAbort = null;
  let suppressMapSync = false;

  // DOM elements
  const els = {
    profileSelect: document.getElementById('profileSelect'),
    newProfileBtn: document.getElementById('newProfileBtn'),
    saveProfileBtn: document.getElementById('saveProfileBtn'),
    deleteProfileBtn: document.getElementById('deleteProfileBtn'),
    searchForm: document.getElementById('searchForm'),
    searchInput: document.getElementById('searchInput'),
    searchResults: document.getElementById('searchResults'),
    latInput: document.getElementById('latInput'),
    lngInput: document.getElementById('lngInput'),
    zoomInput: document.getElementById('zoomInput'),
    zoomNumberInput: document.getElementById('zoomNumberInput'),
    zoomInBtn: document.getElementById('zoomInBtn'),
    zoomOutBtn: document.getElementById('zoomOutBtn'),
    zoomValue: document.getElementById('zoomValue'),
    pickerMapWrap: document.getElementById('pickerMapWrap'),
    windowSelector: document.getElementById('windowSelector'),
    mapViewZoomInBtn: document.getElementById('mapViewZoomInBtn'),
    mapViewZoomOutBtn: document.getElementById('mapViewZoomOutBtn'),
    mapViewFitBtn: document.getElementById('mapViewFitBtn'),
    profileNameInput: document.getElementById('profileNameInput'),
    titleCityInput: document.getElementById('titleCityInput'),
    titleSubtitleInput: document.getElementById('titleSubtitleInput'),
    roadDetailInput: document.getElementById('roadDetailInput'),
    styleCityParksInput: document.getElementById('styleCityParksInput'),
    styleStateParksInput: document.getElementById('styleStateParksInput'),
    styleNationalParksInput: document.getElementById('styleNationalParksInput'),
    styleWetlandsInput: document.getElementById('styleWetlandsInput'),
    styleWaterInput: document.getElementById('styleWaterInput'),
    keyPositionInput: document.getElementById('keyPositionInput'),
    showWaterEdgeInput: document.getElementById('showWaterEdgeInput'),
    backInput: document.getElementById('backInput'),
    distKmInput: document.getElementById('distKmInput'),
    maxSightingsInput: document.getElementById('maxSightingsInput'),
    sightingsModeInput: document.getElementById('sightingsModeInput'),
    timezoneInput: document.getElementById('timezoneInput'),
    refreshRateInput: document.getElementById('refreshRateInput'),
    bedtimeStartInput: document.getElementById('bedtimeStartInput'),
    bedtimeEndInput: document.getElementById('bedtimeEndInput'),
    hotspotInput: document.getElementById('hotspotInput'),
    showLifersInput: document.getElementById('showLifersInput'),
    showLifersLabel: document.getElementById('showLifersLabel'),
    ebirdApiKeyInput: document.getElementById('ebirdApiKeyInput'),
    clearKeyBtn: document.getElementById('clearKeyBtn'),
    ebirdKeyBadge: document.getElementById('ebirdKeyBadge'),
    meApiBadge: document.getElementById('meApiBadge'),
    sampleToggle: document.getElementById('sampleToggle'),
    refreshPreviewBtn: document.getElementById('refreshPreviewBtn'),
    downloadPngBtn: document.getElementById('downloadPngBtn'),
    previewImg: document.getElementById('previewImg'),
    previewLoading: document.getElementById('previewLoading'),
    metaSize: document.getElementById('metaSize'),
    metaCoverage: document.getElementById('metaCoverage'),
    metaSightings: document.getElementById('metaSightings'),
    metaSource: document.getElementById('metaSource'),
    metaWarning: document.getElementById('metaWarning'),
    cloudRedirectUrl: document.getElementById('cloudRedirectUrl'),
    cloudAliasUrl: document.getElementById('cloudAliasUrl'),
    byosServerUrl: document.getElementById('byosServerUrl'),
    statelessRedirectUrl: document.getElementById('statelessRedirectUrl'),
    statelessPngUrl: document.getElementById('statelessPngUrl'),
    devicesList: document.getElementById('devicesList'),
    refreshDevicesBtn: document.getElementById('refreshDevicesBtn'),
    toast: document.getElementById('toast'),
  };

  // --- Toast & unsaved-state helpers ---
  let toastTimer = null;
  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('visible'), 2600);
  }

  function setDirty(isDirty) {
    els.saveProfileBtn.classList.toggle('has-unsaved', isDirty);
    els.saveProfileBtn.textContent = isDirty ? 'Save Profile •' : 'Save Profile';
  }

  // --- Web Mercator viewport bounds helper (mirrors src/geo.js) ---
  function computeViewportBounds(lat, lng, zoom) {
    const clampedLat = Math.max(-82, Math.min(82, lat));
    const cx = lng * DEG_TO_RAD * EARTH_RADIUS;
    const cy = EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + (clampedLat * DEG_TO_RAD) / 2));
    const mpp = WORLD_METERS / (256 * Math.pow(2, zoom));
    const halfW = (800 * mpp) / 2;
    const halfH = (480 * mpp) / 2;

    const toLL = (x, y) => [
      (2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2) * RAD_TO_DEG,
      (x / EARTH_RADIUS) * RAD_TO_DEG,
    ];

    const sw = toLL(cx - halfW, cy - halfH);
    const ne = toLL(cx + halfW, cy + halfH);
    return [sw, ne];
  }

  // --- Leaflet Interactive Picker Map (directly draggable/resizable 800x480 window) ---
  const map = L.map('pickerMap', {
    zoomControl: false,
    zoomSnap: 0,
    zoomDelta: 0.5,
    scrollWheelZoom: false,
    doubleClickZoom: false,
    touchZoom: false,
    boxZoom: false,
  }).setView([36.99387, -122.02153], 10.75);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 18,
  }).addTo(map);

  function clampZoom(z) {
    return Math.max(7, Math.min(16, Number(z) || 11.95));
  }

  function setZoomInputs(z) {
    const clamped = clampZoom(z);
    const fixed = clamped.toFixed(2);
    els.zoomValue.textContent = fixed;
    els.zoomInput.value = String(Math.max(8.0, Math.min(15.5, clamped)));
    els.zoomNumberInput.value = fixed;
  }

  function getCurrentZoom() {
    const num = Number(els.zoomNumberInput.value);
    if (Number.isFinite(num) && num >= 7 && num <= 16) return num;
    return clampZoom(els.zoomInput.value);
  }

  function syncWindowBoxPosition() {
    const lat = Number(els.latInput.value) || 36.99387;
    const lng = Number(els.lngInput.value) || -122.02153;
    const zoom = getCurrentZoom();
    els.zoomValue.textContent = zoom.toFixed(2);

    const [sw, ne] = computeViewportBounds(lat, lng, zoom);
    const nwPt = map.latLngToContainerPoint([ne[0], sw[1]]);
    const sePt = map.latLngToContainerPoint([sw[0], ne[1]]);
    const boxW = Math.max(18, sePt.x - nwPt.x);
    const boxH = Math.max(12, sePt.y - nwPt.y);

    els.windowSelector.style.left = `${nwPt.x}px`;
    els.windowSelector.style.top = `${nwPt.y}px`;
    els.windowSelector.style.width = `${boxW}px`;
    els.windowSelector.style.height = `${boxH}px`;
  }

  function fitReferenceMapToWindow(animate = false) {
    const lat = Number(els.latInput.value) || 36.99387;
    const lng = Number(els.lngInput.value) || -122.02153;
    const zoom = getCurrentZoom();
    const bounds = computeViewportBounds(lat, lng, zoom);
    suppressMapSync = true;
    map.fitBounds(bounds, { padding: [36, 36], animate });
    syncWindowBoxPosition();
    setTimeout(() => {
      suppressMapSync = false;
    }, 60);
  }

  function ensureWindowFitsReferenceView() {
    const wrapW = els.pickerMapWrap.clientWidth || 420;
    const wrapH = els.pickerMapWrap.clientHeight || 310;
    const boxW = parseFloat(els.windowSelector.style.width) || 0;
    const boxH = parseFloat(els.windowSelector.style.height) || 0;
    if (boxW < wrapW * 0.22 || boxW > wrapW * 0.92 || boxH > wrapH * 0.92) {
      fitReferenceMapToWindow(false);
    }
  }

  function updateMapOverlay(recenterLeaflet = false) {
    syncWindowBoxPosition();
    if (recenterLeaflet) {
      fitReferenceMapToWindow(false);
    }
  }

  // Keep the window box locked to its geographic bounds while panning/zooming the reference map
  map.on('move zoom viewreset resize', syncWindowBoxPosition);

  // Clicking on the reference map moves the window center to that location
  map.on('click', (e) => {
    els.latInput.value = Math.max(-82, Math.min(82, e.latlng.lat)).toFixed(5);
    els.lngInput.value = Math.max(-180, Math.min(180, e.latlng.lng)).toFixed(5);
    syncWindowBoxPosition();
    setDirty(true);
    schedulePreview();
    updateSetupUrls();
  });

  // Direct drag-to-move and corner-drag-to-zoom on the 800x480 window selector
  let windowDrag = null;

  function toMercator(lat, lng) {
    const cLat = Math.max(-82, Math.min(82, lat));
    return {
      x: lng * DEG_TO_RAD * EARTH_RADIUS,
      y: EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + (cLat * DEG_TO_RAD) / 2)),
    };
  }

  els.windowSelector.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.stopPropagation();
    e.preventDefault();

    const handle = e.target.closest('.window-handle');
    const startLat = Number(els.latInput.value) || 36.99387;
    const startLng = Number(els.lngInput.value) || -122.02153;

    windowDrag = {
      mode: handle ? 'resize' : 'move',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startLat,
      startLng,
      startZoom: getCurrentZoom(),
      startCenterPt: map.latLngToContainerPoint([startLat, startLng]),
      centerMerc: toMercator(startLat, startLng),
      didMove: false,
    };

    els.windowSelector.classList.add('is-dragging');
    els.windowSelector.setPointerCapture(e.pointerId);
  });

  els.windowSelector.addEventListener('pointermove', (e) => {
    if (!windowDrag || e.pointerId !== windowDrag.pointerId) return;
    e.stopPropagation();

    if (windowDrag.mode === 'move') {
      const dx = e.clientX - windowDrag.startClientX;
      const dy = e.clientY - windowDrag.startClientY;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) windowDrag.didMove = true;
      const nextPt = L.point(windowDrag.startCenterPt.x + dx, windowDrag.startCenterPt.y + dy);
      const nextLL = map.containerPointToLatLng(nextPt);
      const lat = Math.max(-82, Math.min(82, nextLL.lat));
      const lng = Math.max(-180, Math.min(180, nextLL.lng));
      els.latInput.value = lat.toFixed(5);
      els.lngInput.value = lng.toFixed(5);
      syncWindowBoxPosition();
    } else if (windowDrag.mode === 'resize') {
      const rect = els.pickerMapWrap.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const cornerLL = map.containerPointToLatLng(L.point(px, py));
      const cornerMerc = toMercator(cornerLL.lat, cornerLL.lng);
      const halfW = Math.max(50, Math.abs(cornerMerc.x - windowDrag.centerMerc.x));
      const halfH = Math.max(30, Math.abs(cornerMerc.y - windowDrag.centerMerc.y));
      const mpp = Math.max((halfW * 2) / 800, (halfH * 2) / 480);
      const z = Number(clampZoom(Math.log2(WORLD_METERS / (256 * mpp))).toFixed(2));
      if (Math.abs(z - windowDrag.startZoom) >= 0.01) windowDrag.didMove = true;
      setZoomInputs(z);
      syncWindowBoxPosition();
    }
  });

  function finishWindowDrag(e) {
    if (!windowDrag || e.pointerId !== windowDrag.pointerId) return;
    const { mode, didMove } = windowDrag;
    windowDrag = null;
    els.windowSelector.classList.remove('is-dragging');
    if (els.windowSelector.hasPointerCapture(e.pointerId)) {
      els.windowSelector.releasePointerCapture(e.pointerId);
    }
    if (!didMove) return;
    if (mode === 'resize') {
      ensureWindowFitsReferenceView();
    }
    setDirty(true);
    schedulePreview(120);
    updateSetupUrls();
  }

  els.windowSelector.addEventListener('pointerup', finishWindowDrag);
  els.windowSelector.addEventListener('pointercancel', finishWindowDrag);

  // Reference map view toolbar (adjusts only the picker background view, not TRMNL framing)
  [els.mapViewZoomInBtn, els.mapViewZoomOutBtn, els.mapViewFitBtn].forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => e.stopPropagation());
  });
  els.mapViewZoomInBtn.addEventListener('click', () => map.setZoom(map.getZoom() + 0.6));
  els.mapViewZoomOutBtn.addEventListener('click', () => map.setZoom(map.getZoom() - 0.6));
  els.mapViewFitBtn.addEventListener('click', () => fitReferenceMapToWindow(true));

  // --- Read/Write Form State ---
  function readFormState() {
    const bedStart = els.bedtimeStartInput.value.trim();
    const bedEnd = els.bedtimeEndInput.value.trim();
    const distKm = els.distKmInput.value.trim();

    return {
      name: els.profileNameInput.value.trim() || els.titleCityInput.value.trim() || 'Untitled Map',
      titleCity: els.titleCityInput.value.trim(),
      titleSubtitle: els.titleSubtitleInput.value.trim(),
      lat: Number(els.latInput.value),
      lng: Number(els.lngInput.value),
      zoom: getCurrentZoom(),
      roadDetail: els.roadDetailInput.value,
      styleCityParks: els.styleCityParksInput.value,
      styleStateParks: els.styleStateParksInput.value,
      styleNationalParks: els.styleNationalParksInput.value,
      styleWetlands: els.styleWetlandsInput.value,
      styleWater: els.styleWaterInput.value,
      keyPosition: els.keyPositionInput.value,
      showWaterEdge: els.showWaterEdgeInput.checked,
      back: Number(els.backInput.value) || 7,
      distKm: distKm === '' ? null : Number(distKm),
      sightingsMode: els.sightingsModeInput.value === 'all' ? 'all' : 'notable',
      showLifers: els.showLifersInput.checked,
      hotspot: els.hotspotInput.checked,
      maxSightings: Number(els.maxSightingsInput.value) || 40,
      timezone: els.timezoneInput.value.trim() || 'America/Los_Angeles',
      refreshRateSec: Number(els.refreshRateInput.value) || 7200,
      bedtimeStart: bedStart === '' ? null : Number(bedStart),
      bedtimeEnd: bedEnd === '' ? null : Number(bedEnd),
      ebirdApiKey: els.ebirdApiKeyInput.value.trim(),
      clearEbirdApiKey: clearKeyRequested,
    };
  }

  function populateForm(profile) {
    clearKeyRequested = false;
    els.profileNameInput.value = profile.name || '';
    els.titleCityInput.value = profile.titleCity || '';
    els.titleSubtitleInput.value = profile.titleSubtitle ?? 'Rare Bird Sightings';
    els.latInput.value = Number(profile.lat).toFixed(5);
    els.lngInput.value = Number(profile.lng).toFixed(5);
    setZoomInputs(profile.zoom ?? 11.95);
    els.roadDetailInput.value = profile.roadDetail || 'standard';
    els.styleCityParksInput.value = profile.styleCityParks || 'hatch';
    els.styleStateParksInput.value = profile.styleStateParks || 'hatch-wide';
    els.styleNationalParksInput.value = profile.styleNationalParks || 'crosshatch';
    els.styleWetlandsInput.value = profile.styleWetlands || 'stipple';
    els.styleWaterInput.value = profile.styleWater || 'solid';
    els.keyPositionInput.value = profile.keyPosition || 'auto';
    els.showWaterEdgeInput.checked = Boolean(profile.showWaterEdge);
    els.backInput.value = String(profile.back ?? 7);
    els.distKmInput.value = profile.distKm ?? '';
    els.maxSightingsInput.value = String(profile.maxSightings ?? 40);
    els.sightingsModeInput.value = profile.sightingsMode === 'all' ? 'all' : 'notable';
    els.showLifersInput.checked = profile.showLifers !== false;
    els.timezoneInput.value = profile.timezone || 'America/Los_Angeles';
    els.refreshRateInput.value = String(profile.refreshRateSec ?? 7200);
    els.bedtimeStartInput.value = profile.bedtimeStart ?? '';
    els.bedtimeEndInput.value = profile.bedtimeEnd ?? '';
    els.hotspotInput.checked = Boolean(profile.hotspot);
    els.ebirdApiKeyInput.value = '';
    els.clearKeyBtn.classList.toggle('hidden', !profile.hasCustomEbirdKey);

    updateKeyBadge(profile);
    updateMapOverlay(true);
    updateSetupUrls();
    setDirty(false);
  }

  function updateKeyBadge(profile) {
    if (profile && profile.hasCustomEbirdKey && !clearKeyRequested) {
      els.ebirdKeyBadge.textContent = 'Using profile eBird key';
      els.ebirdKeyBadge.className = 'badge badge-ok';
    } else if (configInfo.hasServerEbirdKey) {
      els.ebirdKeyBadge.textContent = 'Using server EBIRD_API_KEY';
      els.ebirdKeyBadge.className = 'badge badge-ok';
    } else {
      els.ebirdKeyBadge.textContent = 'No EBIRD_API_KEY set';
      els.ebirdKeyBadge.className = 'badge badge-warn';
    }
  }

  function updateMeApiBadge(meta = null) {
    if (!els.meApiBadge) return;
    if (!configInfo.hasMeApi) {
      els.meApiBadge.textContent = 'me-api not set';
      els.meApiBadge.className = 'badge badge-warn';
      els.meApiBadge.title = 'Set ME_API_URL & ME_API_TOKEN on the server to match your live life list';
      return;
    }
    if (meta && meta.lifeListActive && meta.lifeListCount !== null && meta.lifeListCount !== undefined) {
      els.meApiBadge.textContent = `Life list: ${meta.lifeListCount} spp`;
      els.meApiBadge.className = 'badge badge-ok';
      els.meApiBadge.title = 'Connected to me-api life list';
      return;
    }
    if (meta && meta.lifeListError) {
      els.meApiBadge.textContent = 'me-api unreachable';
      els.meApiBadge.className = 'badge badge-warn';
      els.meApiBadge.title = meta.lifeListError;
      return;
    }
    els.meApiBadge.textContent = 'me-api configured';
    els.meApiBadge.className = 'badge badge-ok';
    els.meApiBadge.title = 'Connected to me-api life list';
  }

  function buildStatelessQueryString(includeSample = false) {
    const s = readFormState();
    const qs = new URLSearchParams({
      lat: Number(s.lat).toFixed(5),
      lng: Number(s.lng).toFixed(5),
      zoom: Number(s.zoom).toFixed(2),
      titleCity: s.titleCity,
      titleSubtitle: s.titleSubtitle,
      roadDetail: s.roadDetail,
      styleCityParks: s.styleCityParks,
      styleStateParks: s.styleStateParks,
      styleNationalParks: s.styleNationalParks,
      styleWetlands: s.styleWetlands,
      styleWater: s.styleWater,
      keyPosition: s.keyPosition,
      showWaterEdge: s.showWaterEdge ? '1' : '0',
      back: String(s.back),
      sightingsMode: s.sightingsMode,
      showLifers: s.showLifers ? '1' : '0',
      hotspot: s.hotspot ? '1' : '0',
      maxSightings: String(s.maxSightings),
      tz: s.timezone,
      refreshRateSec: String(s.refreshRateSec),
    });
    if (s.distKm) qs.set('distKm', String(s.distKm));
    if (includeSample && els.sampleToggle.checked) qs.set('sample', '1');
    return qs.toString();
  }

  function updateSetupUrls() {
    const base = configInfo.publicBaseUrl || window.location.origin;
    const pid = activeProfileId || 'santa-cruz';
    const statelessQs = buildStatelessQueryString(false);

    els.cloudRedirectUrl.value = `${base}/api/trmnl/redirect/${encodeURIComponent(pid)}`;
    els.cloudAliasUrl.value = `${base}/api/render/${encodeURIComponent(pid)}.png`;
    els.byosServerUrl.value = base;
    els.statelessRedirectUrl.value = `${base}/api/trmnl/redirect?${statelessQs}`;
    els.statelessPngUrl.value = `${base}/api/render.png?${statelessQs}`;
  }

  // --- Live 2-bit PNG Preview ---
  let currentBlobUrl = null;
  async function loadPreview() {
    if (previewAbort) previewAbort.abort();
    previewAbort = new AbortController();

    els.previewLoading.classList.remove('hidden');
    const qs = new URLSearchParams(buildStatelessQueryString(true));
    if (activeProfileId) qs.set('profileId', activeProfileId);
    qs.set('_t', String(Date.now()));

    try {
      const res = await fetch(`/api/preview.png?${qs.toString()}`, {
        signal: previewAbort.signal,
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.detail || errBody.error || `HTTP ${res.status}`);
      }

      const metaHeader = res.headers.get('X-Render-Meta');
      const blob = await res.blob();
      if (currentBlobUrl) URL.revokeObjectURL(currentBlobUrl);
      currentBlobUrl = URL.createObjectURL(blob);

      els.previewImg.src = currentBlobUrl;
      els.downloadPngBtn.href = currentBlobUrl;
      els.downloadPngBtn.download = `rare-birds-${activeProfileId || 'preview'}.png`;

      if (metaHeader) {
        const meta = JSON.parse(metaHeader);
        const kb = (meta.byteLength / 1024).toFixed(1);
        const withinLimit = meta.byteLength < 90000;
        els.metaSize.textContent = `${kb} KB ${withinLimit ? '✓' : '⚠ >90 KB'}`;
        els.metaSize.style.color = withinLimit ? '#12703a' : '#b42318';
        els.metaCoverage.textContent = `${meta.groundWidthKm}×${meta.groundHeightKm} km (r=${meta.distKm} km)`;
        const liferSuffix = meta.liferCount > 0 ? ` · ★ ${meta.liferCount}` : '';
        if (meta.displayedSpeciesCount && meta.displayedSpeciesCount < meta.speciesCount) {
          els.metaSightings.textContent = `${meta.displayedSpeciesCount}/${meta.speciesCount} species (${meta.plottedSightingCount} plotted)${liferSuffix}`;
        } else {
          els.metaSightings.textContent = `${meta.speciesCount} species (${meta.sightingCount} pts)${liferSuffix}`;
        }
        els.metaSource.textContent = meta.source || 'live';
        updateMeApiBadge(meta);

        const warnings = [];
        if (meta.warning) warnings.push(meta.warning);
        if (meta.lifeListError && els.showLifersInput.checked && !els.sampleToggle.checked) {
          warnings.push(`Life list error: ${meta.lifeListError}`);
        }
        if (warnings.length) {
          els.metaWarning.textContent = warnings.join(' · ');
          els.metaWarning.classList.remove('hidden');
        } else {
          els.metaWarning.classList.add('hidden');
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') return;
      els.metaWarning.textContent = `Preview error: ${err.message}`;
      els.metaWarning.classList.remove('hidden');
    } finally {
      els.previewLoading.classList.add('hidden');
    }
  }

  function schedulePreview(delayMs = 260) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(loadPreview, delayMs);
  }

  // --- Profiles API ---
  function renderProfileSelect() {
    els.profileSelect.innerHTML = '';
    for (const p of profiles) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.name} (${p.id})`;
      if (p.id === activeProfileId) opt.selected = true;
      els.profileSelect.appendChild(opt);
    }
    els.deleteProfileBtn.disabled = profiles.length <= 1;
  }

  async function loadProfiles(selectId = null) {
    const res = await fetch('/api/profiles');
    profiles = await res.json();
    if (!profiles.length) return;
    activeProfileId =
      selectId && profiles.some((p) => p.id === selectId)
        ? selectId
        : (activeProfileId && profiles.some((p) => p.id === activeProfileId) ? activeProfileId : profiles[0].id);

    renderProfileSelect();
    const active = profiles.find((p) => p.id === activeProfileId);
    if (active) {
      populateForm(active);
      loadPreview();
    }
  }

  async function saveActiveProfile() {
    const payload = readFormState();
    const isNew = !activeProfileId;
    const url = isNew ? '/api/profiles' : `/api/profiles/${encodeURIComponent(activeProfileId)}`;
    const method = isNew ? 'POST' : 'PUT';

    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json();
    if (!res.ok) {
      showToast(`Save failed: ${body.error || res.status}`);
      return;
    }
    showToast(isNew ? `Created profile "${body.name}"` : `Saved "${body.name}"`);
    await loadProfiles(body.id);
    loadDevices();
  }

  async function createNewProfile() {
    const name = window.prompt('Name for the new map profile (e.g. Monterey Bay, Seattle):');
    if (!name || !name.trim()) return;
    const current = readFormState();
    const res = await fetch('/api/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...current,
        name: name.trim(),
        titleCity: name.trim(),
        ebirdApiKey: '',
      }),
    });
    const body = await res.json();
    if (!res.ok) {
      showToast(`Could not create profile: ${body.error || res.status}`);
      return;
    }
    showToast(`Created "${body.name}"`);
    await loadProfiles(body.id);
    loadDevices();
  }

  async function deleteActiveProfile() {
    if (profiles.length <= 1 || !activeProfileId) return;
    const active = profiles.find((p) => p.id === activeProfileId);
    if (!window.confirm(`Delete profile "${active ? active.name : activeProfileId}"?`)) return;
    const res = await fetch(`/api/profiles/${encodeURIComponent(activeProfileId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      showToast(`Delete failed: ${body.error || res.status}`);
      return;
    }
    showToast('Profile deleted');
    activeProfileId = null;
    await loadProfiles();
    loadDevices();
  }

  // --- BYOS Devices ---
  async function loadDevices() {
    try {
      const res = await fetch('/api/devices');
      const devices = await res.json();
      if (!devices.length) {
        els.devicesList.innerHTML =
          '<p class="muted">No BYOS TRMNL devices have checked in yet. Once you enter the Custom Server URL in TRMNL Wi-Fi setup, your device will appear here.</p>';
        return;
      }

      els.devicesList.innerHTML = '';
      for (const dev of devices) {
        const row = document.createElement('div');
        row.className = 'device-row';

        const meta = document.createElement('div');
        meta.className = 'device-meta';
        const stats = [
          dev.friendlyId,
          dev.batteryVoltage ? `${dev.batteryVoltage}V` : null,
          dev.rssi ? `${dev.rssi} dBm` : null,
          dev.fwVersion ? `FW ${dev.fwVersion}` : null,
          dev.lastSeenAt ? `Seen ${new Date(dev.lastSeenAt).toLocaleString()}` : null,
        ]
          .filter(Boolean)
          .join(' · ');

        meta.innerHTML = `<strong>${escapeHtml(dev.name || dev.mac)}</strong><span class="device-sub">${escapeHtml(dev.mac)} · ${escapeHtml(stats)}</span>`;

        const controls = document.createElement('div');
        controls.className = 'device-controls';
        const select = document.createElement('select');
        for (const p of profiles) {
          const opt = document.createElement('option');
          opt.value = p.id;
          opt.textContent = p.name;
          if (p.id === dev.profileId) opt.selected = true;
          select.appendChild(opt);
        }
        select.addEventListener('change', async () => {
          const upd = await fetch(`/api/devices/${encodeURIComponent(dev.mac)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileId: select.value }),
          });
          if (upd.ok) showToast(`Assigned ${dev.friendlyId} to "${select.options[select.selectedIndex].text}"`);
        });

        controls.appendChild(select);
        row.appendChild(meta);
        row.appendChild(controls);
        els.devicesList.appendChild(row);
      }
    } catch {
      // Ignore device load errors
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Compute ideal TRMNL 800x480 framing zoom for a [south, west, north, east] bbox
  function computeZoomForBbox(bbox) {
    if (!Array.isArray(bbox) || bbox.length !== 4) return null;
    const [south, west, north, east] = bbox.map(Number);
    if (![south, west, north, east].every(Number.isFinite)) return null;
    const toMerc = (lat, lng) => {
      const cLat = Math.max(-82, Math.min(82, lat));
      return {
        x: lng * DEG_TO_RAD * EARTH_RADIUS,
        y: EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + (cLat * DEG_TO_RAD) / 2)),
      };
    };
    const sw = toMerc(south, west);
    const ne = toMerc(north, east);
    const spanX = Math.abs(ne.x - sw.x);
    const spanY = Math.abs(ne.y - sw.y);
    if (spanX < 100 && spanY < 100) return null; // point POI, keep current zoom

    // Add ~25% breathing room around the park/place boundary
    const mppNeeded = Math.max((spanX * 1.25) / 800, (spanY * 1.25) / 480);
    const z = Math.log2(WORLD_METERS / (256 * mppNeeded));
    return Math.max(8.5, Math.min(14.2, Number(z.toFixed(2))));
  }

  // --- Geocode Search ---
  els.searchForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = els.searchInput.value.trim();
    if (q.length < 2) return;
    els.searchResults.innerHTML = '<li>Searching…</li>';
    els.searchResults.classList.remove('hidden');

    try {
      const params = new URLSearchParams({ q });
      const curLat = Number(els.latInput.value);
      const curLng = Number(els.lngInput.value);
      if (Number.isFinite(curLat) && Number.isFinite(curLng)) {
        params.set('lat', curLat.toFixed(4));
        params.set('lng', curLng.toFixed(4));
      }
      const res = await fetch(`/api/geocode?${params.toString()}`);
      const items = await res.json();
      if (!res.ok || !Array.isArray(items) || !items.length) {
        els.searchResults.innerHTML = '<li>No matching locations found.</li>';
        return;
      }
      els.searchResults.innerHTML = '';
      for (const item of items) {
        const li = document.createElement('li');
        const labelSpan = document.createElement('span');
        labelSpan.textContent = item.displayName;
        li.appendChild(labelSpan);
        if (item.tag) {
          const tagSpan = document.createElement('span');
          tagSpan.className = 'search-tag';
          tagSpan.textContent = item.tag;
          li.appendChild(tagSpan);
        }
        li.addEventListener('click', () => {
          els.latInput.value = item.lat.toFixed(5);
          els.lngInput.value = item.lng.toFixed(5);
          if (item.shortName) {
            els.titleCityInput.value = item.shortName;
          }
          const fittedZoom = computeZoomForBbox(item.bbox);
          if (fittedZoom !== null) {
            setZoomInputs(fittedZoom);
          }
          els.searchResults.classList.add('hidden');
          updateMapOverlay(true);
          setDirty(true);
          schedulePreview(80);
          updateSetupUrls();
        });
        els.searchResults.appendChild(li);
      }
    } catch {
      els.searchResults.innerHTML = '<li>Geocoding service unavailable.</li>';
    }
  });

  // --- Event wiring ---
  els.profileSelect.addEventListener('change', () => {
    activeProfileId = els.profileSelect.value;
    const active = profiles.find((p) => p.id === activeProfileId);
    if (active) {
      populateForm(active);
      loadPreview();
    }
  });

  els.newProfileBtn.addEventListener('click', createNewProfile);
  els.saveProfileBtn.addEventListener('click', saveActiveProfile);
  els.deleteProfileBtn.addEventListener('click', deleteActiveProfile);
  els.refreshPreviewBtn.addEventListener('click', loadPreview);
  els.refreshDevicesBtn.addEventListener('click', loadDevices);

  els.clearKeyBtn.addEventListener('click', () => {
    clearKeyRequested = true;
    els.ebirdApiKeyInput.value = '';
    els.clearKeyBtn.classList.add('hidden');
    updateKeyBadge(profiles.find((p) => p.id === activeProfileId));
    showToast('Click Save Profile to remove the custom key');
  });

  [els.latInput, els.lngInput].forEach((input) => {
    input.addEventListener('input', () => {
      updateMapOverlay(true);
      setDirty(true);
      schedulePreview();
      updateSetupUrls();
    });
  });

  function applyZoomChange(newZoom, refitIfNeeded = false) {
    setZoomInputs(newZoom);
    syncWindowBoxPosition();
    if (refitIfNeeded) {
      ensureWindowFitsReferenceView();
    }
    setDirty(true);
    schedulePreview();
    updateSetupUrls();
  }

  els.zoomInput.addEventListener('input', () => {
    applyZoomChange(Number(els.zoomInput.value), false);
  });

  els.zoomInput.addEventListener('change', () => {
    ensureWindowFitsReferenceView();
  });

  els.zoomNumberInput.addEventListener('input', () => {
    const val = Number(els.zoomNumberInput.value);
    if (!Number.isFinite(val) || val < 7 || val > 16) return;
    els.zoomValue.textContent = val.toFixed(2);
    els.zoomInput.value = String(Math.max(8.0, Math.min(15.5, val)));
    syncWindowBoxPosition();
    setDirty(true);
    schedulePreview();
    updateSetupUrls();
  });

  els.zoomNumberInput.addEventListener('change', () => {
    applyZoomChange(Number(els.zoomNumberInput.value), true);
  });

  els.zoomOutBtn.addEventListener('click', (e) => {
    const step = e.shiftKey ? 0.01 : 0.05;
    applyZoomChange(Number((getCurrentZoom() - step).toFixed(2)), true);
  });

  els.zoomInBtn.addEventListener('click', (e) => {
    const step = e.shiftKey ? 0.01 : 0.05;
    applyZoomChange(Number((getCurrentZoom() + step).toFixed(2)), true);
  });

  [
    els.profileNameInput,
    els.bedtimeStartInput,
    els.bedtimeEndInput,
    els.ebirdApiKeyInput,
  ].forEach((input) => {
    input.addEventListener('input', () => setDirty(true));
  });

  els.sightingsModeInput.addEventListener('change', () => {
    const mode = els.sightingsModeInput.value;
    const sub = els.titleSubtitleInput.value.trim();
    if (mode === 'all' && sub === 'Rare Bird Sightings') {
      els.titleSubtitleInput.value = 'Recent Bird Sightings';
    } else if (mode === 'notable' && sub === 'Recent Bird Sightings') {
      els.titleSubtitleInput.value = 'Rare Bird Sightings';
    }
    setDirty(true);
    schedulePreview();
    updateSetupUrls();
  });

  [
    els.titleCityInput,
    els.titleSubtitleInput,
    els.roadDetailInput,
    els.styleCityParksInput,
    els.styleStateParksInput,
    els.styleNationalParksInput,
    els.styleWetlandsInput,
    els.styleWaterInput,
    els.keyPositionInput,
    els.showWaterEdgeInput,
    els.backInput,
    els.distKmInput,
    els.maxSightingsInput,
    els.timezoneInput,
    els.refreshRateInput,
    els.hotspotInput,
    els.showLifersInput,
    els.sampleToggle,
  ].forEach((input) => {
    const evt = input.type === 'checkbox' || input.tagName === 'SELECT' ? 'change' : 'input';
    input.addEventListener(evt, () => {
      if (input !== els.sampleToggle) setDirty(true);
      schedulePreview();
      updateSetupUrls();
    });
  });

  // Tabs
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
    });
  });

  // Copy buttons
  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const input = document.getElementById(btn.dataset.target);
      if (!input) return;
      try {
        await navigator.clipboard.writeText(input.value);
        showToast('Copied to clipboard');
      } catch {
        input.select();
        document.execCommand('copy');
        showToast('Copied to clipboard');
      }
    });
  });

  // --- Boot ---
  async function init() {
    try {
      const res = await fetch('/api/config-info');
      configInfo = await res.json();
    } catch {
      // Fallback to defaults
    }

    if (els.showLifersLabel) {
      els.showLifersLabel.title = configInfo.hasMeApi
        ? 'Connected to me-api life list'
        : 'Set ME_API_URL & ME_API_TOKEN on the server to match your live life list (sample preview still shows stars)';
    }
    updateMeApiBadge();

    // Default sample toggle ON only when no server eBird key is configured yet
    if (!configInfo.hasServerEbirdKey) {
      els.sampleToggle.checked = true;
    }

    await loadProfiles();
    await loadDevices();
  }

  init();
})();
