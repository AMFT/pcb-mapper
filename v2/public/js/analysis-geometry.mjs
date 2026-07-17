/**
 * Canonical geometry contract for PCB image analysis.
 *
 * All accepted coordinates are normalized to 0..1 in the transmitted image
 * space. The canvas layer is responsible for mapping them to board space.
 */

const COLLECTION_ALIASES = {
  holes: ['holes', 'vias', 'drills', 'through_holes'],
  pads: ['pads', 'smd_pads', 'through_hole_pads'],
  traces: ['traces', 'tracks', 'routes', 'segments'],
  silkscreen: ['silkscreen', 'silk', 'text_labels'],
};

export function canonicalizeAnalysisGeometry(payload, imageMeta = {}) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  const width = positiveNumber(raw.image_width) || positiveNumber(raw.width) || positiveNumber(imageMeta.width);
  const height = positiveNumber(raw.image_height) || positiveNumber(raw.height) || positiveNumber(imageMeta.height);
  const rejected = [];

  const geometry = {
    imageVisible: raw.image_visible !== false,
    reason: stringValue(raw.reason),
    holes: collect(raw, COLLECTION_ALIASES.holes).map((item, index) => {
      const point = normalizePoint(item, width, height);
      if (!point) return reject(rejected, 'holes', index, 'missing or out-of-range center coordinates');
      return {
        ...point,
        type: normalizeHoleType(item?.type || item?.kind),
        label: stringValue(item?.label || item?.name),
        confidence: confidenceValue(item?.confidence),
      };
    }).filter(Boolean),
    pads: collect(raw, COLLECTION_ALIASES.pads).map((item, index) => {
      const point = normalizePoint(item, width, height);
      const size = normalizeSize(item, width, height);
      if (!point) return reject(rejected, 'pads', index, 'missing or out-of-range center coordinates');
      return {
        ...point,
        w: size.w || defaultNormalizedSize(14, width),
        h: size.h || defaultNormalizedSize(8, height),
        label: stringValue(item?.label || item?.name),
        confidence: confidenceValue(item?.confidence),
      };
    }).filter(Boolean),
    traces: collect(raw, COLLECTION_ALIASES.traces).map((item, index) => {
      const sourcePoints = tracePoints(item);
      const points = sourcePoints.map(point => normalizePoint(point, width, height)).filter(Boolean);
      if (points.length < 2) return reject(rejected, 'traces', index, 'trace needs at least two valid points');
      return {
        points,
        width: normalizeLength(item?.width ?? item?.thickness, width) || defaultNormalizedSize(3, width),
        label: stringValue(item?.label || item?.name || item?.net),
        confidence: confidenceValue(item?.confidence),
      };
    }).filter(Boolean),
    silkscreen: collect(raw, COLLECTION_ALIASES.silkscreen).map((item, index) => {
      const point = normalizePoint(item, width, height);
      const size = normalizeSize(item, width, height);
      const text = stringValue(item?.text || item?.label || item?.value).slice(0, 64);
      if (!point || !text) return reject(rejected, 'silkscreen', index, 'text and valid coordinates are required');
      return {
        ...point,
        w: size.w,
        h: size.h,
        text,
        angle: finiteNumber(item?.angle) || 0,
        confidence: confidenceValue(item?.confidence),
      };
    }).filter(Boolean),
    outline: normalizeOutline(raw.outline ?? raw.board_outline, width, height, rejected),
    notes: normalizeNotes(raw.notes),
  };

  const accepted = {
    holes: geometry.holes.length,
    pads: geometry.pads.length,
    traces: geometry.traces.length,
    silkscreen: geometry.silkscreen.length,
    outline: geometry.outline.length >= 3 ? 1 : 0,
  };

  return {
    geometry,
    diagnostics: {
      accepted,
      acceptedTotal: Object.values(accepted).reduce((sum, value) => sum + value, 0),
      rejected,
      rejectedTotal: rejected.length,
      sourceDimensions: { width: width || null, height: height || null },
      sourceKeys: Object.keys(raw).sort(),
    },
  };
}

function collect(raw, aliases) {
  return aliases.flatMap(key => Array.isArray(raw[key]) ? raw[key] : []);
}

function normalizePoint(value, width, height) {
  if (!value) return null;
  let x;
  let y;
  if (Array.isArray(value)) [x, y] = value;
  else {
    x = value.x ?? value.cx ?? value.center?.x ?? value.center?.[0];
    y = value.y ?? value.cy ?? value.center?.y ?? value.center?.[1];
    if ((x == null || y == null) && Array.isArray(value.bbox) && value.bbox.length >= 4) {
      x = (finiteNumber(value.bbox[0]) + finiteNumber(value.bbox[2])) / 2;
      y = (finiteNumber(value.bbox[1]) + finiteNumber(value.bbox[3])) / 2;
    }
  }

  x = finiteNumber(x);
  y = finiteNumber(y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x > 1 || y > 1) {
    if (!width || !height) return null;
    x /= width;
    y /= height;
  }
  if (x < -0.02 || x > 1.02 || y < -0.02 || y > 1.02) return null;
  return { x: clamp01(x), y: clamp01(y) };
}

function normalizeSize(item, width, height) {
  let w = item?.w ?? item?.width;
  let h = item?.h ?? item?.height;
  if ((w == null || h == null) && Array.isArray(item?.bbox) && item.bbox.length >= 4) {
    w = Math.abs(finiteNumber(item.bbox[2]) - finiteNumber(item.bbox[0]));
    h = Math.abs(finiteNumber(item.bbox[3]) - finiteNumber(item.bbox[1]));
  }
  return { w: normalizeLength(w, width), h: normalizeLength(h, height) };
}

function normalizeLength(value, dimension) {
  const number = positiveNumber(value);
  if (!number) return 0;
  if (number <= 1) return number;
  return dimension ? number / dimension : 0;
}

function tracePoints(item) {
  if (Array.isArray(item)) return item;
  const points = item?.points || item?.path || item?.polyline;
  if (Array.isArray(points)) return points;
  if ([item?.x1, item?.y1, item?.x2, item?.y2].every(value => Number.isFinite(Number(value)))) {
    return [{ x: item.x1, y: item.y1 }, { x: item.x2, y: item.y2 }];
  }
  return [];
}

function normalizeOutline(value, width, height, rejected) {
  const source = Array.isArray(value) ? value : value?.points || value?.polygon || [];
  if (!Array.isArray(source) || source.length === 0) return [];
  const points = source.map(point => normalizePoint(point, width, height)).filter(Boolean);
  if (points.length < 3) {
    reject(rejected, 'outline', 0, 'outline needs at least three valid points');
    return [];
  }
  return points;
}

function normalizeNotes(value) {
  if (Array.isArray(value)) return value.map(stringValue).filter(Boolean).slice(0, 20);
  const note = stringValue(value);
  return note ? [note] : [];
}

function normalizeHoleType(value) {
  const type = stringValue(value).toLowerCase();
  if (/test/.test(type)) return 'testpoint';
  if (/through|mount|pin/.test(type)) return 'through-hole';
  return 'via';
}

function confidenceValue(value) {
  let confidence = finiteNumber(value);
  if (!Number.isFinite(confidence)) return 0.5;
  if (confidence > 1) confidence /= 100;
  return clamp01(confidence);
}

function defaultNormalizedSize(pixels, dimension) {
  return dimension ? pixels / dimension : 0.01;
}

function reject(rejected, kind, index, reason) {
  rejected.push({ kind, index, reason });
  return null;
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function positiveNumber(value) {
  const number = finiteNumber(value);
  return number > 0 ? number : 0;
}

function stringValue(value) {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}
