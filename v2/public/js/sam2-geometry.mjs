const KIND_LIMITS = {
  holes: 320,
  pads: 320,
  traces: 192,
  silkscreen: 192,
  outline: 1,
};

export function buildSam2Prompts(geometry, options = {}) {
  const source = geometry || {};
  const prompts = [];
  const seeds = [];
  const add = (kind, index, seed, points, box) => {
    const id = `${kind}-${index + 1}`;
    const normalizedPoints = points
      .map(point => ({ x: clamp01(point.x), y: clamp01(point.y), positive: point.positive !== false }))
      .filter(point => Number.isFinite(point.x) && Number.isFinite(point.y));
    if (!normalizedPoints.length && !box) return;
    const normalizedBox = box ? normalizeBox(box) : null;
    prompts.push({
      id,
      label: samLabel(kind, seed),
      points: normalizedPoints,
      ...(normalizedBox ? { box: normalizedBox } : {}),
    });
    seeds.push({ id, kind, index, ...seed, promptBox: normalizedBox, promptPoints: normalizedPoints });
  };

  (source.holes || []).slice(0, KIND_LIMITS.holes).forEach((hole, index) => {
    add('holes', index, hole, [hole], boxAround(hole.x, hole.y, Math.max(0.008, number(hole.w, 0.025)), Math.max(0.008, number(hole.h, 0.025))));
  });
  (source.pads || []).slice(0, KIND_LIMITS.pads).forEach((pad, index) => {
    const halfW = Math.max(0.008, number(pad.w, 0.025) / 2);
    const halfH = Math.max(0.008, number(pad.h, 0.018) / 2);
    add('pads', index, pad, [pad], boxAround(pad.x, pad.y, halfW * 1.35, halfH * 1.35));
  });
  (source.traces || []).slice(0, KIND_LIMITS.traces).forEach((trace, index) => {
    const box = Array.isArray(trace.box) ? normalizeBox(trace.box) : boundsForPoints(trace.points || [], Math.max(0.012, number(trace.width, 0.005) * 4));
    const points = [...samplePoints(trace.points || [], 4), ...negativeBoxCorners(box)];
    add('traces', index, trace, points, box);
  });
  (source.silkscreen || []).slice(0, KIND_LIMITS.silkscreen).forEach((silk, index) => {
    add('silkscreen', index, silk, [silk], boxAround(silk.x, silk.y, Math.max(0.01, number(silk.w, 0.045)), Math.max(0.01, number(silk.h, 0.025))));
  });
  if ((source.outline || []).length >= 3) {
    const center = centroid(source.outline);
    add('outline', 0, { confidence: 0.8 }, [center], boundsForPoints(source.outline, 0.01));
  }

  const maxPrompts = Math.max(1, Math.min(1024, number(options.maxPrompts, 512)));
  return { prompts: prompts.slice(0, maxPrompts), seeds: seeds.slice(0, maxPrompts) };
}

export function sam2MasksToGeometry(payload, seeds, imageMeta = {}) {
  const width = positiveInt(imageMeta.width);
  const height = positiveInt(imageMeta.height);
  const seedById = new Map((seeds || []).map(seed => [seed.id, seed]));
  const bestById = selectBestMasks(extractMaskItems(payload));
  const geometry = { holes: [], pads: [], traces: [], silkscreen: [], outline: [], notes: [] };
  const rejected = [];

  for (const [id, item] of bestById) {
    const seed = seedById.get(id) || inferSeed(item, id);
    if (!seed) {
      rejected.push({ id, reason: 'mask did not match a segmentation prompt' });
      continue;
    }
    try {
      const decoded = decodeSam2Rle(extractRle(item));
      if (width && decoded.width !== width || height && decoded.height !== height) {
        rejected.push({ id, reason: `mask dimensions ${decoded.width}x${decoded.height} did not match ${width || '?'}x${height || '?'}` });
        continue;
      }
      const stats = maskStats(decoded.mask, decoded.width, decoded.height);
      if (!stats.area) {
        rejected.push({ id, reason: 'mask was empty' });
        continue;
      }
      const invalidReason = validateMaskForSeed(seed, stats, decoded.width, decoded.height);
      if (invalidReason) {
        rejected.push({ id, reason: invalidReason });
        continue;
      }
      const confidence = combinedConfidence(seed.confidence, maskScore(item));
      appendGeometry(geometry, seed, stats, decoded, confidence);
    } catch (error) {
      rejected.push({ id, reason: error.message });
    }
  }

  const missing = (seeds || []).filter(seed => !bestById.has(seed.id));
  if (missing.length) geometry.notes.push(`${missing.length} prompt${missing.length === 1 ? '' : 's'} returned no mask`);
  if (rejected.length) geometry.notes.push(`${rejected.length} mask${rejected.length === 1 ? '' : 's'} rejected during geometry conversion`);
  return {
    geometry,
    diagnostics: {
      prompts: (seeds || []).length,
      masks: bestById.size,
      accepted: {
        holes: geometry.holes.length,
        pads: geometry.pads.length,
        traces: geometry.traces.length,
        silkscreen: geometry.silkscreen.length,
        outline: geometry.outline.length >= 3 ? 1 : 0,
      },
      rejected,
    },
  };
}

export function binaryMaskToTraces(mask, width, height, options = {}) {
  if (!mask || mask.length !== width * height) return [];
  const stats = maskStats(mask, width, height);
  if (!stats.area) return [];
  const centerlines = traceCenterlines(mask, width, height, stats, {
    maxGrid: Math.max(128, Math.min(768, number(options.maxGrid, 384))),
    maxTraces: Math.max(1, Math.min(1024, number(options.maxTraces, 384))),
  });
  const totalLength = centerlines.reduce((sum, line) => sum + polylineLength(line.map(point => ({
    x: point.x * width,
    y: point.y * height,
  }))), 0);
  const estimatedWidth = totalLength > 0 ? stats.area / totalLength : 3;
  const normalizedWidth = Math.max(1 / width, Math.min(0.018, estimatedWidth / width));
  return centerlines.map((points, index) => ({
    points,
    width: normalizedWidth,
    label: `calibrated trace ${index + 1}`,
    confidence: number(options.confidence, 0.92),
  }));
}

export function decodeSam2Rle(rle) {
  if (!rle || typeof rle !== 'object') throw new Error('mask did not include RLE data');
  const size = rle.size || rle.shape || [rle.height, rle.width];
  const height = positiveInt(size?.[0]);
  const width = positiveInt(size?.[1]);
  if (!width || !height) throw new Error('RLE size was missing or invalid');
  const counts = normalizeCounts(rle.counts ?? rle.runs);
  const expected = width * height;
  const encoded = new Uint8Array(expected);
  let offset = 0;
  let value = 0;
  for (const run of counts) {
    if (!Number.isInteger(run) || run < 0 || offset + run > expected) throw new Error('RLE counts were invalid');
    if (value) encoded.fill(1, offset, offset + run);
    offset += run;
    value = value ? 0 : 1;
  }
  if (offset !== expected) throw new Error(`RLE decoded to ${offset} pixels; expected ${expected}`);

  const defaultOrder = String(rle.format || '').toLowerCase() === 'coco-rle' ? 'F' : 'C';
  const order = String(rle.order || rle.layout || defaultOrder).toUpperCase();
  if (order !== 'F' && order !== 'FORTRAN') return { mask: encoded, width, height };
  const rowMajor = new Uint8Array(expected);
  for (let index = 0; index < expected; index++) {
    const y = index % height;
    const x = Math.floor(index / height);
    rowMajor[y * width + x] = encoded[index];
  }
  return { mask: rowMajor, width, height };
}

function extractMaskItems(payload) {
  const source = payload?.results || payload?.segments || payload?.predictions || payload?.masks || payload?.data?.results || payload?.data;
  if (!Array.isArray(source)) return [];
  return source.flatMap(item => {
    if (!Array.isArray(item?.masks)) return [item];
    return item.masks.map((mask, index) => ({ ...item, ...mask, mask_index: index, masks: undefined }));
  });
}

function selectBestMasks(items) {
  const selected = new Map();
  for (const item of items) {
    const id = String(item?.prompt_id ?? item?.id ?? item?.prompt?.id ?? '').trim();
    if (!id) continue;
    const current = selected.get(id);
    if (!current || maskScore(item) > maskScore(current)) selected.set(id, item);
  }
  return selected;
}

function extractRle(item) {
  const candidate = item?.rle || item?.mask_rle || item?.segmentation || item?.mask?.rle || item?.mask;
  if (candidate?.counts != null || candidate?.runs != null) return candidate;
  if (item?.counts != null && item?.size) return item;
  return null;
}

function normalizeCounts(value) {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value !== 'string') throw new Error('RLE counts were missing');
  const text = value.trim();
  if (/^[\d,\s]+$/.test(text)) return text.split(/[\s,]+/).filter(Boolean).map(Number);
  return decodeCocoCounts(text);
}

function decodeCocoCounts(text) {
  const counts = [];
  let cursor = 0;
  while (cursor < text.length) {
    let value = 0;
    let shift = 0;
    let current;
    do {
      current = text.charCodeAt(cursor++) - 48;
      if (current < 0 || current > 63) throw new Error('compressed RLE contained invalid characters');
      value |= (current & 0x1f) << (5 * shift++);
    } while (current & 0x20);
    if (current & 0x10) value |= -1 << (5 * shift);
    if (counts.length > 2) value += counts[counts.length - 2];
    counts.push(value);
  }
  return counts;
}

function appendGeometry(geometry, seed, stats, decoded, confidence) {
  const maskX = (stats.cx + 0.5) / decoded.width;
  const maskY = (stats.cy + 0.5) / decoded.height;
  const x = Number.isFinite(seed.x) ? seed.x : maskX;
  const y = Number.isFinite(seed.y) ? seed.y : maskY;
  if (seed.kind === 'holes') {
    geometry.holes.push({ x, y, type: seed.type || 'via', label: seed.label || '', confidence });
    return;
  }
  if (seed.kind === 'pads') {
    geometry.pads.push({
      x,
      y,
      w: (stats.maxX - stats.minX + 1) / decoded.width,
      h: (stats.maxY - stats.minY + 1) / decoded.height,
      label: seed.label || '',
      confidence,
    });
    return;
  }
  if (seed.kind === 'silkscreen') {
    geometry.silkscreen.push({
      x, y,
      w: (stats.maxX - stats.minX + 1) / decoded.width,
      h: (stats.maxY - stats.minY + 1) / decoded.height,
      text: seed.text || seed.label || '?',
      angle: number(seed.angle, 0),
      confidence,
    });
    return;
  }
  if (seed.kind === 'outline') {
    const outline = maskHull(decoded.mask, decoded.width, decoded.height);
    if (outline.length >= 3) geometry.outline = outline;
    return;
  }
  if (seed.kind === 'traces') {
    const centerlines = traceCenterlines(decoded.mask, decoded.width, decoded.height, stats);
    if (!centerlines.length) return;
    const lengthPixels = centerlines.reduce((sum, line) => sum + polylineLength(line.map(point => ({
      x: point.x * decoded.width,
      y: point.y * decoded.height,
    }))), 0);
    const widthPixels = lengthPixels > 0 ? stats.area / lengthPixels : Math.min(stats.maxX - stats.minX + 1, stats.maxY - stats.minY + 1);
    centerlines.forEach((points, index) => geometry.traces.push({
      points,
      width: Math.max(1 / decoded.width, widthPixels / decoded.width),
      label: seed.label ? `${seed.label}${centerlines.length > 1 ? `.${index + 1}` : ''}` : '',
      confidence,
    }));
  }
}

function validateMaskForSeed(seed, stats, width, height) {
  const box = seed.promptBox;
  if (!box || !['holes', 'pads', 'silkscreen'].includes(seed.kind)) return '';
  const expectedW = Math.max(1 / width, box[2] - box[0]);
  const expectedH = Math.max(1 / height, box[3] - box[1]);
  const maskW = (stats.maxX - stats.minX + 1) / width;
  const maskH = (stats.maxY - stats.minY + 1) / height;
  const areaRatio = stats.area / Math.max(1, expectedW * width * expectedH * height);
  const limit = seed.kind === 'silkscreen' ? 4 : 6;
  if (maskW > expectedW * limit || maskH > expectedH * limit || areaRatio > limit * limit) {
    return `${seed.kind} mask expanded far outside its candidate region`;
  }
  const maskX = (stats.cx + 0.5) / width;
  const maskY = (stats.cy + 0.5) / height;
  const centerX = Number.isFinite(seed.x) ? seed.x : (box[0] + box[2]) / 2;
  const centerY = Number.isFinite(seed.y) ? seed.y : (box[1] + box[3]) / 2;
  if (Math.abs(maskX - centerX) > expectedW * limit || Math.abs(maskY - centerY) > expectedH * limit) {
    return `${seed.kind} mask moved away from its candidate region`;
  }
  return '';
}

function negativeBoxCorners(box) {
  if (!box) return [];
  const insetX = Math.min(0.004, Math.max(0, (box[2] - box[0]) * 0.04));
  const insetY = Math.min(0.004, Math.max(0, (box[3] - box[1]) * 0.04));
  return [
    { x: box[0] + insetX, y: box[1] + insetY, positive: false },
    { x: box[2] - insetX, y: box[1] + insetY, positive: false },
    { x: box[2] - insetX, y: box[3] - insetY, positive: false },
    { x: box[0] + insetX, y: box[3] - insetY, positive: false },
  ];
}

function maskStats(mask, width, height) {
  let area = 0;
  let sumX = 0;
  let sumY = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      area++;
      sumX += x;
      sumY += y;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return { area, cx: area ? sumX / area : 0, cy: area ? sumY / area : 0, minX, minY, maxX, maxY };
}

function traceCenterlines(mask, width, height, stats, options = {}) {
  const maxGrid = number(options.maxGrid, 192);
  const scale = Math.max(1, Math.ceil(Math.max(width, height) / maxGrid));
  const gridW = Math.ceil(width / scale);
  const gridH = Math.ceil(height / scale);
  const grid = new Uint8Array(gridW * gridH);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x]) grid[Math.floor(y / scale) * gridW + Math.floor(x / scale)] = 1;
    }
  }
  thinMask(grid, gridW, gridH);
  const branches = skeletonBranches(grid, gridW, gridH);
  const usable = branches
    .filter(path => polylineLength(path) >= Math.max(2, Math.max(gridW, gridH) * 0.008))
    .sort((a, b) => polylineLength(b) - polylineLength(a))
    .slice(0, number(options.maxTraces, 256))
    .map(path => simplifyPath(path.map(point => ({
      x: clamp01(((point.x + 0.5) * scale) / width),
      y: clamp01(((point.y + 0.5) * scale) / height),
    })), 0.0035))
    .filter(path => path.length >= 2);
  if (usable.length) return usable;
  const path = longestSkeletonPath(grid, gridW, gridH);
  if (path.length >= 2) return [simplifyPath(path.map(point => ({
    x: clamp01(((point.x + 0.5) * scale) / width),
    y: clamp01(((point.y + 0.5) * scale) / height),
  })), 0.0035)];
  const fallback = pcaEndpoints(mask, width, height, stats);
  return fallback.length >= 2 ? [fallback] : [];
}

function skeletonBranches(mask, width, height) {
  const nodes = [];
  for (let index = 0; index < mask.length; index++) if (mask[index]) nodes.push(index);
  if (nodes.length < 2) return [];
  const visited = new Set();
  const paths = [];
  const edgeKey = (a, b) => a < b ? `${a}:${b}` : `${b}:${a}`;
  const walk = (start, first) => {
    const path = [start];
    let previous = start;
    let current = first;
    visited.add(edgeKey(previous, current));
    while (true) {
      path.push(current);
      const adjacent = skeletonNeighbors(mask, width, height, current);
      if (adjacent.length !== 2) break;
      const next = adjacent[0] === previous ? adjacent[1] : adjacent[0];
      const key = edgeKey(current, next);
      if (visited.has(key)) break;
      visited.add(key);
      previous = current;
      current = next;
    }
    return path.map(node => ({ x: node % width, y: Math.floor(node / width) }));
  };

  for (const node of nodes) {
    const adjacent = skeletonNeighbors(mask, width, height, node);
    if (adjacent.length === 2) continue;
    for (const next of adjacent) {
      if (!visited.has(edgeKey(node, next))) paths.push(walk(node, next));
    }
  }
  for (const node of nodes) {
    for (const next of skeletonNeighbors(mask, width, height, node)) {
      if (!visited.has(edgeKey(node, next))) paths.push(walk(node, next));
    }
  }
  return paths;
}

function thinMask(mask, width, height) {
  let changed = true;
  const remove = [];
  while (changed) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      remove.length = 0;
      for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
          const index = y * width + x;
          if (!mask[index]) continue;
          const n = neighbors(mask, width, x, y);
          const count = n.reduce((sum, value) => sum + value, 0);
          if (count < 2 || count > 6 || transitions(n) !== 1) continue;
          const first = pass === 0 ? n[0] * n[2] * n[4] : n[0] * n[2] * n[6];
          const second = pass === 0 ? n[2] * n[4] * n[6] : n[0] * n[4] * n[6];
          if (!first && !second) remove.push(index);
        }
      }
      if (remove.length) changed = true;
      remove.forEach(index => { mask[index] = 0; });
    }
  }
}

function neighbors(mask, width, x, y) {
  return [
    mask[(y - 1) * width + x], mask[(y - 1) * width + x + 1],
    mask[y * width + x + 1], mask[(y + 1) * width + x + 1],
    mask[(y + 1) * width + x], mask[(y + 1) * width + x - 1],
    mask[y * width + x - 1], mask[(y - 1) * width + x - 1],
  ];
}

function transitions(values) {
  let count = 0;
  for (let index = 0; index < values.length; index++) {
    if (!values[index] && values[(index + 1) % values.length]) count++;
  }
  return count;
}

function longestSkeletonPath(mask, width, height) {
  const nodes = [];
  const endpoints = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      const node = y * width + x;
      nodes.push(node);
      if (skeletonNeighbors(mask, width, height, node).length === 1) endpoints.push(node);
    }
  }
  if (nodes.length < 2) return [];
  const first = endpoints[0] ?? nodes[0];
  const a = farthestNode(mask, width, height, first);
  const b = farthestNode(mask, width, height, a.node, true);
  const path = [];
  let cursor = b.node;
  while (cursor != null) {
    path.push({ x: cursor % width, y: Math.floor(cursor / width) });
    if (cursor === a.node) break;
    cursor = b.previous.get(cursor);
  }
  return path.reverse();
}

function farthestNode(mask, width, height, start, keepPrevious = false) {
  const queue = [start];
  const distance = new Map([[start, 0]]);
  const previous = new Map();
  let farthest = start;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const node = queue[cursor];
    if (distance.get(node) > distance.get(farthest)) farthest = node;
    for (const next of skeletonNeighbors(mask, width, height, node)) {
      if (distance.has(next)) continue;
      distance.set(next, distance.get(node) + 1);
      if (keepPrevious) previous.set(next, node);
      queue.push(next);
    }
  }
  return { node: farthest, previous };
}

function skeletonNeighbors(mask, width, height, node) {
  const x = node % width;
  const y = Math.floor(node / width);
  const result = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx;
      const ny = y + dy;
      if (nx >= 0 && nx < width && ny >= 0 && ny < height && mask[ny * width + nx]) result.push(ny * width + nx);
    }
  }
  return result;
}

function pcaEndpoints(mask, width, height, stats) {
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (let y = stats.minY; y <= stats.maxY; y++) {
    for (let x = stats.minX; x <= stats.maxX; x++) {
      if (!mask[y * width + x]) continue;
      const dx = x - stats.cx;
      const dy = y - stats.cy;
      xx += dx * dx;
      yy += dy * dy;
      xy += dx * dy;
    }
  }
  const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
  const vx = Math.cos(angle);
  const vy = Math.sin(angle);
  let min = Infinity;
  let max = -Infinity;
  for (let y = stats.minY; y <= stats.maxY; y++) {
    for (let x = stats.minX; x <= stats.maxX; x++) {
      if (!mask[y * width + x]) continue;
      const projection = (x - stats.cx) * vx + (y - stats.cy) * vy;
      min = Math.min(min, projection);
      max = Math.max(max, projection);
    }
  }
  if (!Number.isFinite(min) || max - min < 1) return [];
  return [min, max].map(distance => ({
    x: clamp01((stats.cx + vx * distance + 0.5) / width),
    y: clamp01((stats.cy + vy * distance + 0.5) / height),
  }));
}

function maskHull(mask, width, height) {
  const points = [];
  const step = Math.max(1, Math.floor(Math.max(width, height) / 256));
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      if (!mask[y * width + x]) continue;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1 ||
        !mask[y * width + Math.max(0, x - 1)] || !mask[y * width + Math.min(width - 1, x + 1)] ||
        !mask[Math.max(0, y - 1) * width + x] || !mask[Math.min(height - 1, y + 1) * width + x]) {
        points.push({ x, y });
      }
    }
  }
  if (points.length < 3) return [];
  const hull = convexHull(points);
  return simplifyPath(hull.map(point => ({ x: (point.x + 0.5) / width, y: (point.y + 0.5) / height })), 0.003);
}

function convexHull(points) {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper = [];
  for (let index = sorted.length - 1; index >= 0; index--) {
    const point = sorted[index];
    while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function simplifyPath(points, tolerance) {
  if (points.length <= 2) return points;
  let maxDistance = 0;
  let split = 0;
  for (let index = 1; index < points.length - 1; index++) {
    const distance = pointLineDistance(points[index], points[0], points.at(-1));
    if (distance > maxDistance) {
      maxDistance = distance;
      split = index;
    }
  }
  if (maxDistance <= tolerance) return [points[0], points.at(-1)];
  return simplifyPath(points.slice(0, split + 1), tolerance).slice(0, -1)
    .concat(simplifyPath(points.slice(split), tolerance));
}

function pointLineDistance(point, start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (!dx && !dy) return Math.hypot(point.x - start.x, point.y - start.y);
  const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
}

function inferSeed(item, id) {
  const label = String(item?.label || item?.prompt?.label || '').toLowerCase();
  const kind = /outline|board/.test(label) ? 'outline'
    : /silk|text/.test(label) ? 'silkscreen'
      : /trace|track|copper/.test(label) ? 'traces'
        : /pad/.test(label) ? 'pads'
          : /hole|via|drill|test/.test(label) ? 'holes' : '';
  return kind ? { id, kind, label } : null;
}

function maskScore(item) {
  const value = item?.score ?? item?.confidence ?? item?.iou_score ?? item?.scores?.[item?.mask_index || 0] ?? 0;
  return Math.max(0, Math.min(1, number(value, 0)));
}

function combinedConfidence(seed, mask) {
  const seedConfidence = Math.max(0, Math.min(1, number(seed, 0.5)));
  return Math.max(0, Math.min(1, seedConfidence * 0.35 + mask * 0.65));
}

function samLabel(kind, seed) {
  if (kind === 'holes') return seed.type === 'through-hole' ? 'through_hole' : seed.type === 'testpoint' ? 'testpoint' : 'via';
  if (kind === 'pads') return 'pad';
  if (kind === 'traces') return 'copper_trace';
  if (kind === 'silkscreen') return 'silkscreen';
  return 'board_outline';
}

function boxAround(x, y, halfW, halfH) {
  return [number(x, 0.5) - halfW, number(y, 0.5) - halfH, number(x, 0.5) + halfW, number(y, 0.5) + halfH];
}

function boundsForPoints(points, margin = 0) {
  if (!points.length) return null;
  const xs = points.map(point => number(point.x, NaN)).filter(Number.isFinite);
  const ys = points.map(point => number(point.y, NaN)).filter(Number.isFinite);
  if (!xs.length || !ys.length) return null;
  return [Math.min(...xs) - margin, Math.min(...ys) - margin, Math.max(...xs) + margin, Math.max(...ys) + margin];
}

function normalizeBox(box) {
  const x0 = clamp01(Math.min(number(box[0], 0), number(box[2], 1)));
  const y0 = clamp01(Math.min(number(box[1], 0), number(box[3], 1)));
  const x1 = clamp01(Math.max(number(box[0], 0), number(box[2], 1)));
  const y1 = clamp01(Math.max(number(box[1], 0), number(box[3], 1)));
  return [x0, y0, x1, y1];
}

function samplePoints(points, limit) {
  if (points.length <= limit) return points;
  return Array.from({ length: limit }, (_, index) => points[Math.round(index * (points.length - 1) / (limit - 1))]);
}

function centroid(points) {
  const valid = points.filter(point => Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y)));
  if (!valid.length) return { x: 0.5, y: 0.5 };
  return {
    x: valid.reduce((sum, point) => sum + Number(point.x), 0) / valid.length,
    y: valid.reduce((sum, point) => sum + Number(point.y), 0) / valid.length,
  };
}

function polylineLength(points) {
  let length = 0;
  for (let index = 1; index < points.length; index++) length += Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y);
  return length;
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
