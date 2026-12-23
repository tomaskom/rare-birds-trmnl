'use strict';

const fs = require('fs');
const path = require('path');
const { createCanvas, ImageData, GlobalFonts } = require('@napi-rs/canvas');
const { DISPLAY_WIDTH, DISPLAY_HEIGHT } = require('./geo');
const { encode2BitGrayscalePng } = require('./png2bit');

// Register bundled Noto Sans fonts for identical rendering locally and on Railway
const FONTS_DIR = path.join(__dirname, '..', 'assets', 'fonts');
let fontsRegistered = false;
let FONT_FAMILY = 'sans-serif';

function ensureFonts() {
  if (fontsRegistered) return;
  fontsRegistered = true;
  const regularPath = path.join(FONTS_DIR, 'NotoSans-Regular.ttf');
  const boldPath = path.join(FONTS_DIR, 'NotoSans-Bold.ttf');
  if (fs.existsSync(regularPath)) {
    GlobalFonts.registerFromPath(regularPath, 'RareBirdsSans');
    FONT_FAMILY = 'RareBirdsSans';
  }
  if (fs.existsSync(boldPath)) {
    GlobalFonts.registerFromPath(boldPath, 'RareBirdsSans');
    FONT_FAMILY = 'RareBirdsSans';
  }
}

function indexToLetter(index) {
  // 0 -> A, 25 -> Z, 26 -> AA, etc.
  let n = index;
  let label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

function drawStarPath(ctx, cx, cy, outerR, innerR) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = -Math.PI / 2 + (i * Math.PI) / 5;
    const x = cx + Math.cos(angle) * r;
    const y = cy + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function rectsOverlap(a, b, pad = 2) {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  );
}

function formatRefreshTimestamp(date, timezone) {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'America/Los_Angeles',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
    return dtf.format(date).replace(',', '');
  } catch {
    return date.toISOString().slice(5, 16).replace('T', ' ') + ' UTC';
  }
}

function chooseNiceScaleKm(viewport) {
  // Pick a clean scale bar width between 55px and 130px
  const pxPerKm = viewport.width / Math.max(0.1, viewport.groundWidthKm);
  const candidates = [0.25, 0.5, 1, 2, 5, 10, 20, 50];
  for (const km of candidates) {
    const px = km * pxPerKm;
    if (px >= 55 && px <= 135) {
      return { km, px: Math.round(px) };
    }
  }
  return { km: 2, px: Math.max(40, Math.min(130, Math.round(2 * pxPerKm))) };
}

function truncateTextToWidth(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = '…';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid) + ellipsis).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, Math.max(1, lo)).trimEnd() + ellipsis;
}

/**
 * Darken and smooth small anti-aliased black text on a white box for 2-bit e-ink:
 * pulls core stems cleanly into pure Black (#000) while using Dark Grey (#555)
 * and subtle Light Grey (#AAA) for smooth anti-aliased curves.
 */
function boostWhiteBoxTextContrast(ctx, rect) {
  const x = Math.max(0, Math.floor(rect.x));
  const y = Math.max(0, Math.floor(rect.y));
  const w = Math.max(1, Math.ceil(rect.w));
  const h = Math.max(1, Math.ceil(rect.h));
  const img = ctx.getImageData(x, y, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = d[i];
    let out = 255;
    if (lum < 115) out = 0;
    else if (lum < 185) out = 85;
    else if (lum < 230) out = 170;
    d[i] = d[i + 1] = d[i + 2] = out;
  }
  ctx.putImageData(img, x, y);
}

/**
 * Composite title, bird sightings, collision-avoided letter labels, species key,
 * scale bar, and status bar onto the 4-shade base map and encode as a TRMNL OG
 * native 2-bit grayscale PNG.
 */
function renderDisplayPng({ baseMapRgba, viewport, sightings, config, meta = {} }) {
  ensureFonts();

  const width = viewport.width || DISPLAY_WIDTH;
  const height = viewport.height || DISPLAY_HEIGHT;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  // 1. Blit pre-rendered 4-shade base map
  const imgData = new ImageData(new Uint8ClampedArray(baseMapRgba), width, height);
  ctx.putImageData(imgData, 0, 0);

  const obstacles = [];

  // 2. Title Box (top-left, matching esp32-ebird-epd's white-backed title style)
  const sightingsMode = (meta.sightingsMode || config.sightingsMode) === 'all' ? 'all' : 'notable';
  const defaultSubtitle = sightingsMode === 'all' ? 'Recent Bird Sightings' : 'Rare Bird Sightings';
  const titleCity = (config.titleCity || '').trim();
  const titleSubtitle = (config.titleSubtitle ?? defaultSubtitle).trim();
  const titlePad = 6;
  const titleX = 16;
  let titleY = 14;

  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';

  if (titleCity) {
    ctx.font = `700 24px "${FONT_FAMILY}"`;
    const m = ctx.measureText(titleCity);
    const boxW = Math.ceil(m.width) + titlePad * 2;
    const boxH = 28 + titlePad * 2 - 4;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(titleX - titlePad, titleY - 3, boxW, boxH);
    ctx.fillStyle = '#000000';
    ctx.fillText(titleCity, titleX, titleY);
    obstacles.push({ x: titleX - titlePad, y: titleY - 3, w: boxW, h: boxH });
    titleY += boxH + 4;
  }

  if (titleSubtitle) {
    ctx.font = `600 17px "${FONT_FAMILY}"`;
    const m = ctx.measureText(titleSubtitle);
    const boxW = Math.ceil(m.width) + titlePad * 2;
    const boxH = 21 + titlePad * 2 - 4;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(titleX - titlePad, titleY - 3, boxW, boxH);
    ctx.fillStyle = '#000000';
    ctx.fillText(titleSubtitle, titleX, titleY);
    obstacles.push({ x: titleX - titlePad, y: titleY - 3, w: boxW, h: boxH });
  }

  // 3. Build Species Key (unique species -> A, B, C...)
  const speciesMap = new Map();
  const birdKey = [];
  const keyedSightings = [];

  for (const s of sightings) {
    const isLifer = Boolean(s.isLifer);
    let entry = speciesMap.get(s.comName);
    if (!entry) {
      const letter = indexToLetter(birdKey.length);
      entry = { letter, comName: s.comName, count: 0, isLifer };
      speciesMap.set(s.comName, entry);
      birdKey.push(entry);
    } else if (isLifer) {
      entry.isLifer = true;
    }
    entry.count += 1;
    keyedSightings.push({ ...s, letter: entry.letter, isLifer: entry.isLifer });
  }

  const liferCount = birdKey.filter((entry) => entry.isLifer).length;

  // Only plot pins/letters for species that fit in the 19-line Species Key so
  // every map label can be looked up on the static e-ink display.
  const maxKeyLines = Math.min(birdKey.length, 19);
  const displayedEntries = birdKey.slice(0, maxKeyLines);
  const hasOverflow = birdKey.length > maxKeyLines;
  const displayedLetters = new Set(displayedEntries.map((entry) => entry.letter));
  const plottedSightings = hasOverflow
    ? keyedSightings.filter((s) => displayedLetters.has(s.letter))
    : keyedSightings;

  // 4. Precompute bottom scale bar & status pill rects so key placement & labels avoid them cleanly
  const scale = chooseNiceScaleKm(viewport);
  const scaleLabel = scale.km < 1 ? `${Math.round(scale.km * 1000)} m` : `${scale.km} km`;
  ctx.font = `600 11px "${FONT_FAMILY}"`;
  const scaleTextW = Math.ceil(ctx.measureText(scaleLabel).width);
  const scaleBoxW = Math.max(scale.px, scaleTextW) + 14;
  const scaleBoxH = 22;
  const scaleX = 10;
  const scaleY = height - scaleBoxH - 6;
  const scaleRect = { x: scaleX, y: scaleY, w: scaleBoxW, h: scaleBoxH };
  obstacles.push(scaleRect);

  const refreshedAt = meta.fetchedAt ? new Date(meta.fetchedAt) : new Date();
  const tsStr = formatRefreshTimestamp(refreshedAt, config.timezone);
  const backDays = meta.back || config.back || 7;
  const statusParts = [];
  if (meta.source === 'sample') {
    statusParts.push(liferCount > 0 ? `Sample preview • ${liferCount} ${liferCount === 1 ? 'lifer' : 'lifers'}` : 'Sample preview');
  } else {
    statusParts.push(`${birdKey.length} species • ${keyedSightings.length} sightings (${backDays}d)`);
    if (liferCount > 0) {
      statusParts.push(`${liferCount} ${liferCount === 1 ? 'lifer' : 'lifers'}`);
    }
  }
  if (meta.warning && birdKey.length > 0) {
    statusParts.push(meta.warning);
  }
  statusParts.push(`Updated ${tsStr}`);
  const statusText = statusParts.join('  •  ');

  ctx.font = `600 11px "${FONT_FAMILY}"`;
  const statusW = Math.ceil(ctx.measureText(statusText).width) + 14;
  const statusH = 20;
  const statusX = width - statusW - 10;
  const statusY = height - statusH - 6;
  const statusRect = { x: statusX, y: statusY, w: statusW, h: statusH };
  obstacles.push(statusRect);

  // Choose corner for Species Key Box ('auto' | 'top-right' | 'bottom-left' | 'bottom-right')
  const titleObstacles = obstacles.filter((o) => o !== scaleRect && o !== statusRect);
  const chooseKeyRect = (keyW, keyH) => {
    const candidates = {
      'top-right': { x: width - 10 - keyW, y: 12, w: keyW, h: keyH },
      'bottom-left': { x: 10, y: Math.max(12, scaleY - keyH - 6), w: keyW, h: keyH },
      'bottom-right': { x: width - 10 - keyW, y: Math.max(12, statusY - keyH - 6), w: keyW, h: keyH },
    };

    const requested = config.keyPosition || 'auto';
    if (requested !== 'auto' && candidates[requested]) {
      return { corner: requested, rect: candidates[requested] };
    }

    // Auto: pick corner covering the fewest sightings (tie-breaker: top-right -> bottom-left -> bottom-right)
    const order = ['top-right', 'bottom-left', 'bottom-right'];
    let bestCorner = 'top-right';
    let bestScore = Infinity;

    for (const corner of order) {
      const rect = candidates[corner];
      let coveredBirds = 0;
      for (const s of plottedSightings) {
        const dotBox = { x: s.x - 4, y: s.y - 4, w: 8, h: 8 };
        if (rectsOverlap(dotBox, rect, 6)) {
          coveredBirds += 1;
        }
      }
      const hitsTitle = titleObstacles.some((ob) => rectsOverlap(rect, ob, 4)) ? 1 : 0;
      const score = coveredBirds * 10 + hitsTitle * 50;
      if (score < bestScore) {
        bestScore = score;
        bestCorner = corner;
      }
    }

    return { corner: bestCorner, rect: candidates[bestCorner] };
  };

  // Compute & Draw Species Key Box
  const keyPadX = 8;
  const keyPadY = 7;
  const keyLineHeight = 18;
  const maxKeyWidth = 235;

  ctx.font = `400 13.5px "${FONT_FAMILY}"`;
  let keyRect = null;
  let chosenKeyCorner = 'top-right';

  if (birdKey.length > 0) {
    const letterColWidth = 24;
    const starSlotWidth = 15;
    const baseMaxNameWidth = maxKeyWidth - keyPadX * 2 - letterColWidth;

    let widestRow = 0;
    const formattedRows = displayedEntries.map((entry) => {
      const maxNameWidth = entry.isLifer ? baseMaxNameWidth - starSlotWidth : baseMaxNameWidth;
      const name = truncateTextToWidth(ctx, entry.comName, maxNameWidth);
      const nameW = Math.ceil(ctx.measureText(name).width);
      const rowW = letterColWidth + nameW + (entry.isLifer ? starSlotWidth : 0);
      if (rowW > widestRow) widestRow = rowW;
      return { letter: entry.letter, name, nameW, isLifer: entry.isLifer };
    });

    if (hasOverflow) {
      const moreText = `+ ${birdKey.length - maxKeyLines} more species`;
      const moreW = Math.ceil(ctx.measureText(moreText).width);
      if (moreW > widestRow) widestRow = moreW;
    }

    const rowCount = formattedRows.length + (hasOverflow ? 1 : 0);
    const keyW = Math.min(maxKeyWidth, Math.max(130, widestRow + keyPadX * 2));
    const keyH = rowCount * keyLineHeight + keyPadY * 2 - 2;

    const picked = chooseKeyRect(keyW, keyH);
    chosenKeyCorner = picked.corner;
    keyRect = picked.rect;
    obstacles.push(keyRect);

    // Crisp white background with subtle 1px black frame
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(keyRect.x, keyRect.y, keyW, keyH);
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 1;
    ctx.strokeRect(keyRect.x + 0.5, keyRect.y + 0.5, keyW - 1, keyH - 1);

    ctx.textBaseline = 'top';
    ctx.fillStyle = '#000000';

    formattedRows.forEach((row, i) => {
      const y = keyRect.y + keyPadY + i * keyLineHeight;
      ctx.font = `700 13px "${FONT_FAMILY}"`;
      ctx.fillText(`${row.letter}.`, keyRect.x + keyPadX, y);
      ctx.font = `400 13.5px "${FONT_FAMILY}"`;
      ctx.fillText(row.name, keyRect.x + keyPadX + letterColWidth, y);
      if (row.isLifer) {
        const starX = keyRect.x + keyPadX + letterColWidth + row.nameW + 8;
        const starY = y + 7.5;
        drawStarPath(ctx, starX, starY, 5.2, 2.3);
        ctx.fillStyle = '#000000';
        ctx.fill();
      }
    });

    if (hasOverflow) {
      const y = keyRect.y + keyPadY + formattedRows.length * keyLineHeight;
      ctx.font = `700 12px "${FONT_FAMILY}"`;
      ctx.fillText(`+ ${birdKey.length - maxKeyLines} more species`, keyRect.x + keyPadX, y + 1);
    }

    boostWhiteBoxTextContrast(ctx, keyRect);
  } else {
    const emptyMsg = meta.warning
      ? meta.warning
      : sightingsMode === 'all'
        ? `No recent sightings (${meta.back || config.back || 7}d)`
        : `No notable sightings (${meta.back || config.back || 7}d)`;
    ctx.font = `600 13px "${FONT_FAMILY}"`;
    const msgW = Math.ceil(ctx.measureText(emptyMsg).width);
    const keyW = msgW + keyPadX * 2;
    const keyH = 26;
    const picked = chooseKeyRect(keyW, keyH);
    chosenKeyCorner = picked.corner;
    keyRect = picked.rect;
    obstacles.push(keyRect);

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(keyRect.x, keyRect.y, keyW, keyH);
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 1;
    ctx.strokeRect(keyRect.x + 0.5, keyRect.y + 0.5, keyW - 1, keyH - 1);
    ctx.fillStyle = '#000000';
    ctx.fillText(emptyMsg, keyRect.x + keyPadX, keyRect.y + 5);

    boostWhiteBoxTextContrast(ctx, keyRect);
  }

  // 5. Group sightings by pixel pin so multi-bird locations draw ONE dot + ONE grouped label (e.g. "A,C,D,E,F")
  const locationPinsMap = new Map();
  for (const s of plottedSightings) {
    const pinKey = `${s.x},${s.y}`;
    let pin = locationPinsMap.get(pinKey);
    if (!pin) {
      pin = { x: s.x, y: s.y, letters: [], isHotspot: Boolean(s.isHotspot), hasLifer: false };
      locationPinsMap.set(pinKey, pin);
    }
    if (s.isLifer) {
      pin.hasLifer = true;
    }
    if (!pin.letters.includes(s.letter)) {
      pin.letters.push(s.letter);
    }
  }

  const placedLabels = [];
  const dotRadius = 4;
  const starPinOuterR = 6.2;
  const starPinInnerR = 2.7;
  const dotObstacles = [];
  const visiblePins = [];

  for (const pin of locationPinsMap.values()) {
    const pinRadius = pin.hasLifer ? Math.ceil(starPinOuterR) : dotRadius;
    const dotBox = { x: pin.x - pinRadius, y: pin.y - pinRadius, w: pinRadius * 2, h: pinRadius * 2 };
    const hiddenUnderUi =
      (keyRect && rectsOverlap(dotBox, keyRect, 0)) ||
      obstacles.some((ob) => ob !== keyRect && ob.y < height - 40 && rectsOverlap(dotBox, ob, 0));

    if (!hiddenUnderUi) {
      if (pin.hasLifer) {
        // Crisp 5-point star marker with white knockout halo for lifer locations
        ctx.save();
        ctx.lineJoin = 'round';
        ctx.lineWidth = 3.2;
        ctx.strokeStyle = '#FFFFFF';
        drawStarPath(ctx, pin.x, pin.y, starPinOuterR, starPinInnerR);
        ctx.stroke();
        ctx.fillStyle = '#000000';
        ctx.fill();
        ctx.restore();
      } else {
        // Thin white halo ensures black dot pops cleanly over dark-grey roads
        ctx.beginPath();
        ctx.arc(pin.x, pin.y, dotRadius + 1.5, 0, Math.PI * 2);
        ctx.fillStyle = '#FFFFFF';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(pin.x, pin.y, dotRadius, 0, Math.PI * 2);
        ctx.fillStyle = '#000000';
        ctx.fill();
      }

      dotObstacles.push(dotBox);
      visiblePins.push(pin);
    }
  }

  // Place collision-avoided grouped labels (avoiding UI boxes, other labels, AND other dots!)
  ctx.font = `700 13px "${FONT_FAMILY}"`;
  ctx.textBaseline = 'top';
  const lineH = 14;

  // Sort letters alphabetically within each pin for clean reading (e.g. "A,C,D,E,F")
  for (const pin of visiblePins) {
    pin.letters.sort((a, b) => a.length - b.length || a.localeCompare(b));

    // Split long multi-bird labels into compact lines so dense hotspots stay legible
    const lines = [];
    if (pin.letters.length <= 4) {
      lines.push(pin.letters.join(','));
    } else if (pin.letters.length <= 10) {
      const split = Math.ceil(pin.letters.length / 2);
      lines.push(pin.letters.slice(0, split).join(','));
      lines.push(pin.letters.slice(split).join(','));
    } else {
      const perLine = Math.ceil(pin.letters.length / 3);
      for (let i = 0; i < pin.letters.length; i += perLine) {
        lines.push(pin.letters.slice(i, i + perLine).join(','));
      }
    }

    const labelW = Math.max(...lines.map((l) => Math.ceil(ctx.measureText(l).width)));
    const labelH = lines.length * lineH;
    const pad = pin.hasLifer ? 9 : 7;

    const candidates = [
      [pad, -labelH / 2], // right
      [-labelW / 2, pad], // bottom
      [-pad - labelW, -labelH / 2], // left
      [-labelW / 2, -pad - labelH], // top
      [pad, pad - 2], // bottom-right
      [pad, -pad - labelH + 2], // top-right
      [-pad - labelW, pad - 2], // bottom-left
      [-pad - labelW, -pad - labelH + 2], // top-left
      // Secondary slightly wider ring if crowded
      [pad + 6, -labelH / 2],
      [-pad - labelW - 6, -labelH / 2],
      [-labelW / 2, pad + 6],
      [-labelW / 2, -pad - labelH - 6],
    ];

    let chosen = null;
    let bestFallback = null;
    let bestFallbackScore = Infinity;

    for (const [dx, dy] of candidates) {
      const lx = Math.round(pin.x + dx);
      const ly = Math.round(pin.y + dy);
      if (lx < 4 || lx + labelW > width - 4 || ly < 4 || ly + labelH > height - 4) {
        continue;
      }
      const rect = { x: lx, y: ly, w: labelW, h: labelH };
      const uiHits = obstacles.filter((ob) => rectsOverlap(rect, ob, 2)).length;
      const dotHits = dotObstacles.filter((ob) => rectsOverlap(rect, ob, 1)).length;
      const labelHits = placedLabels.filter((pl) => rectsOverlap(rect, pl.rect, 2)).length;

      if (uiHits === 0 && dotHits === 0 && labelHits === 0) {
        chosen = { rect, lines };
        break;
      }

      // Track least-crowded valid in-bounds fallback so a bird label is never silently lost
      const score = uiHits * 100 + labelHits * 10 + dotHits * 5;
      if (score < bestFallbackScore) {
        bestFallbackScore = score;
        bestFallback = { rect, lines };
      }
    }

    if (chosen) {
      placedLabels.push(chosen);
    } else if (bestFallback && bestFallbackScore < 100) {
      placedLabels.push(bestFallback);
    }
  }

  // Render labels with crisp white knockout outline for legibility over dark-grey roads
  ctx.font = `700 13px "${FONT_FAMILY}"`;
  ctx.lineJoin = 'round';
  for (const lbl of placedLabels) {
    lbl.lines.forEach((lineText, idx) => {
      const y = lbl.rect.y + idx * lineH;
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 3.5;
      ctx.strokeText(lineText, lbl.rect.x, y);
      ctx.fillStyle = '#000000';
      ctx.fillText(lineText, lbl.rect.x, y);
    });
  }

  // 6. Scale Bar (bottom-left)
  ctx.font = `600 11px "${FONT_FAMILY}"`;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(scaleX, scaleY, scaleBoxW, scaleBoxH);
  ctx.fillStyle = '#000000';
  const barX = scaleX + 7;
  const barY = scaleY + 15;
  ctx.fillRect(barX, barY, scale.px, 2);
  ctx.fillRect(barX, barY - 4, 2, 6);
  ctx.fillRect(barX + scale.px - 2, barY - 4, 2, 6);
  ctx.fillText(scaleLabel, barX + 4, scaleY + 2);
  boostWhiteBoxTextContrast(ctx, scaleRect);

  // 7. Compact Bottom-Right Status Bar
  ctx.font = `600 11px "${FONT_FAMILY}"`;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(statusX, statusY, statusW, statusH);
  ctx.fillStyle = '#000000';
  ctx.fillText(statusText, statusX + 7, statusY + 4);
  boostWhiteBoxTextContrast(ctx, statusRect);

  // 8. Encode strictly to TRMNL OG 2-bit Grayscale PNG (4 shades, no dithering)
  const finalRgba = ctx.getImageData(0, 0, width, height).data;
  const pngBuffer = encode2BitGrayscalePng(finalRgba, width, height);

  return {
    pngBuffer,
    width,
    height,
    byteLength: pngBuffer.length,
    speciesCount: birdKey.length,
    displayedSpeciesCount: displayedEntries.length,
    sightingCount: keyedSightings.length,
    plottedSightingCount: plottedSightings.length,
    liferCount,
    birdKey,
    keyPositionUsed: chosenKeyCorner,
  };
}

module.exports = {
  renderDisplayPng,
  indexToLetter,
};
