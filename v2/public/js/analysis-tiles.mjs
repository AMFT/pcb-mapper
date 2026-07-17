const DEFAULT_TILE_SIZE = 1280;
const DEFAULT_OVERLAP = 192;

export function createAnalysisTiles(width, height, options = {}) {
  const imageWidth = positiveInt(width);
  const imageHeight = positiveInt(height);
  if (!imageWidth || !imageHeight) return [];
  const tileSize = Math.max(256, positiveInt(options.tileSize) || DEFAULT_TILE_SIZE);
  const overlap = Math.min(tileSize - 1, Math.max(0, positiveInt(options.overlap) || DEFAULT_OVERLAP));
  const xs = axisStarts(imageWidth, tileSize, overlap);
  const ys = axisStarts(imageHeight, tileSize, overlap);
  const tiles = [];
  for (let row = 0; row < ys.length; row++) {
    for (let column = 0; column < xs.length; column++) {
      const x = xs[column];
      const y = ys[row];
      tiles.push({
        id: `tile-${row + 1}-${column + 1}`,
        row,
        column,
        x,
        y,
        width: Math.min(tileSize, imageWidth - x),
        height: Math.min(tileSize, imageHeight - y),
        imageWidth,
        imageHeight,
      });
    }
  }
  return tiles;
}

export function mapTileGeometryToImage(geometry, tile) {
  const source = geometry || {};
  const mapPoint = point => ({
    ...point,
    x: clamp01((tile.x + number(point?.x, 0) * tile.width) / tile.imageWidth),
    y: clamp01((tile.y + number(point?.y, 0) * tile.height) / tile.imageHeight),
  });
  return {
    imageVisible: source.imageVisible !== false,
    reason: source.reason || '',
    holes: (source.holes || []).map(mapPoint),
    pads: (source.pads || []).map(pad => ({
      ...mapPoint(pad),
      w: clamp01(number(pad.w, 0) * tile.width / tile.imageWidth),
      h: clamp01(number(pad.h, 0) * tile.height / tile.imageHeight),
    })),
    traces: (source.traces || []).map(trace => ({
      ...trace,
      points: (trace.points || []).map(mapPoint),
      width: clamp01(number(trace.width, 0) * tile.width / tile.imageWidth),
    })).filter(trace => trace.points.length >= 2),
    silkscreen: (source.silkscreen || []).map(mapPoint),
    outline: (source.outline || []).map(mapPoint),
    notes: (source.notes || []).map(String),
  };
}

export function mergeAnalysisGeometry(parts, options = {}) {
  const sources = (parts || []).filter(Boolean);
  const merged = {
    imageVisible: sources.some(source => source.imageVisible !== false),
    reason: sources.map(source => source.reason).find(Boolean) || '',
    holes: [],
    pads: [],
    traces: [],
    silkscreen: [],
    outline: [],
    notes: [],
  };
  for (const source of sources) {
    mergePoints(merged.holes, source.holes, options.holeDistance || 0.009);
    mergePoints(merged.pads, source.pads, options.padDistance || 0.012, padSimilar);
    mergeTraces(merged.traces, source.traces, options.traceDistance || 0.018);
    mergePoints(merged.silkscreen, source.silkscreen, options.silkDistance || 0.014, silkSimilar);
    if (polygonArea(source.outline || []) > polygonArea(merged.outline)) merged.outline = source.outline.map(point => ({ ...point }));
    for (const note of source.notes || []) if (note && !merged.notes.includes(String(note))) merged.notes.push(String(note));
  }
  merged.notes = merged.notes.slice(0, 30);
  return merged;
}

function axisStarts(length, tileSize, overlap) {
  if (length <= tileSize) return [0];
  const stride = Math.max(1, tileSize - overlap);
  const count = Math.max(2, Math.ceil((length - tileSize) / stride) + 1);
  const last = length - tileSize;
  return Array.from({ length: count }, (_, index) => Math.round(last * index / (count - 1)));
}

function mergePoints(target, candidates = [], distance, similar = () => true) {
  for (const candidate of candidates) {
    if (!Number.isFinite(candidate?.x) || !Number.isFinite(candidate?.y)) continue;
    const duplicate = target.find(item => Math.hypot(item.x - candidate.x, item.y - candidate.y) <= distance && similar(item, candidate));
    if (!duplicate) {
      target.push({ ...candidate });
      continue;
    }
    if (number(candidate.confidence, 0) > number(duplicate.confidence, 0)) Object.assign(duplicate, candidate);
  }
}

function mergeTraces(target, candidates = [], distance) {
  for (const trace of candidates) {
    if (!Array.isArray(trace?.points) || trace.points.length < 2) continue;
    const ends = [trace.points[0], trace.points.at(-1)];
    const duplicate = target.find(item => {
      const other = [item.points[0], item.points.at(-1)];
      const direct = pointDistance(ends[0], other[0]) + pointDistance(ends[1], other[1]);
      const reversed = pointDistance(ends[0], other[1]) + pointDistance(ends[1], other[0]);
      return Math.min(direct, reversed) <= distance * 2;
    });
    if (!duplicate) target.push({ ...trace, points: trace.points.map(point => ({ ...point })) });
    else if (number(trace.confidence, 0) > number(duplicate.confidence, 0)) Object.assign(duplicate, trace, { points: trace.points.map(point => ({ ...point })) });
  }
}

function padSimilar(a, b) {
  const aw = Math.max(0.001, number(a.w, 0.01));
  const ah = Math.max(0.001, number(a.h, 0.01));
  const bw = Math.max(0.001, number(b.w, 0.01));
  const bh = Math.max(0.001, number(b.h, 0.01));
  return Math.max(aw / bw, bw / aw, ah / bh, bh / ah) < 2.5;
}

function silkSimilar(a, b) {
  const left = String(a.text || '').trim().toLowerCase();
  const right = String(b.text || '').trim().toLowerCase();
  return !left || !right || left === right;
}

function pointDistance(a, b) {
  return Math.hypot(number(a?.x, 0) - number(b?.x, 0), number(a?.y, 0) - number(b?.y, 0));
}

function polygonArea(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  let area = 0;
  for (let index = 0; index < points.length; index++) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    area += number(current?.x, 0) * number(next?.y, 0) - number(next?.x, 0) * number(current?.y, 0);
  }
  return Math.abs(area) / 2;
}

function number(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function positiveInt(value) {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, Number(value)));
}
