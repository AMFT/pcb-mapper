import { detectImageFeatureCandidates } from './image-feature-candidates.mjs';

const CLASS_NAMES = ['copper', 'silkscreen', 'substrate'];

export function analyzeHierarchicalImage(imageData, width, height, options = {}) {
  const pixels = imageData?.data || imageData;
  if (!pixels || pixels.length < width * height * 4) throw new Error('Image pixel data was missing or incomplete');
  const base = detectImageFeatureCandidates(imageData, width, height, options);
  if (!base.geometry.imageVisible || !base.diagnostics.bounds) return { ...base, featureMap: null };

  const colors = {
    copper: normalizeColor(base.diagnostics.copper),
    silkscreen: normalizeColor(base.diagnostics.silkscreen) || { r: 255, g: 255, b: 255 },
    substrate: normalizeColor(base.diagnostics.substrate),
  };
  if (!colors.copper || !colors.substrate) {
    base.diagnostics.hierarchy = { enabled: false, reason: 'Copper or substrate color could not be resolved', tiles: 0 };
    return { ...base, featureMap: null };
  }

  const bounds = base.diagnostics.bounds;
  const tolerance = clamp(Number(options.colorTolerance) || base.diagnostics.calibration?.colorTolerance || 30, 6, 110);
  const total = width * height;
  const globalMaps = Object.fromEntries(CLASS_NAMES.map(name => [name, new Uint8Array(total)]));
  const accumulators = Object.fromEntries(CLASS_NAMES.map(name => [name, new Float32Array(total)]));
  const weights = new Float32Array(total);
  buildGlobalMaps(pixels, width, height, bounds, colors, tolerance, globalMaps);
  seedAccumulators(globalMaps, accumulators, weights, bounds, width);

  const maxDepth = clamp(Math.floor(Number(options.maxDepth) || 2), 1, 3);
  const overlapRatio = clamp(Number(options.overlapRatio) || 0.12, 0, 0.3);
  const minTileSize = Math.max(24, Math.floor(Number(options.minTileSize) || 320));
  const refineThreshold = clamp(Number(options.refineThreshold) || 0.16, 0.02, 0.8);
  const queue = splitTile({ ...bounds, depth: 0, id: 'board' }, overlapRatio, width, height);
  const diagnostics = [];
  while (queue.length) {
    const tile = queue.shift();
    const evidence = addTileEvidence(pixels, width, height, tile, colors, tolerance, globalMaps, accumulators, weights);
    diagnostics.push({ id: tile.id, depth: tile.depth, ...evidence });
    const canSplit = tile.depth < maxDepth
      && tile.maxX - tile.minX + 1 >= minTileSize * 2
      && tile.maxY - tile.minY + 1 >= minTileSize * 2;
    // Always complete the 4 x 4 second level. Deeper levels remain adaptive so
    // the routine spends extra work only on ambiguous or edge-dense regions.
    if (canSplit && (tile.depth === 1 || evidence.refineScore >= refineThreshold)) {
      queue.push(...splitTile(tile, overlapRatio, width, height));
    }
  }

  const probabilities = Object.fromEntries(CLASS_NAMES.map(name => [name, new Uint8Array(total)]));
  const uncertainty = new Uint8Array(total);
  const masks = Object.fromEntries(CLASS_NAMES.map(name => [name, new Uint8Array(total)]));
  const threshold = clamp(Number(options.maskThreshold) || 0.52, 0.2, 0.9);
  for (let y = bounds.minY; y <= bounds.maxY; y++) {
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      const index = y * width + x;
      const divisor = weights[index] || 1;
      const values = CLASS_NAMES.map(name => clamp(accumulators[name][index] / divisor, 0, 1));
      for (let classIndex = 0; classIndex < CLASS_NAMES.length; classIndex++) {
        probabilities[CLASS_NAMES[classIndex]][index] = Math.round(values[classIndex] * 255);
      }
      const ordered = [...values].sort((a, b) => b - a);
      const classCompetition = ordered[0] > 0.001 ? ordered[1] / ordered[0] : 1;
      uncertainty[index] = Math.round(clamp(classCompetition, 0, 1) * 255);
      const winner = values.indexOf(ordered[0]);
      if (ordered[0] >= threshold) masks[CLASS_NAMES[winner]][index] = 1;
    }
  }
  masks.copper = bridgeSinglePixelGaps(masks.copper, width, height, bounds);

  const resolvedOptions = {
    ...options,
    bounds,
    copperColor: colorHex(colors.copper),
    silkscreenColor: colorHex(colors.silkscreen),
    substrateColor: colorHex(colors.substrate),
    featureMasks: masks,
  };
  const result = detectImageFeatureCandidates(imageData, width, height, resolvedOptions);
  const depthCounts = diagnostics.reduce((counts, tile) => {
    counts[tile.depth] = (counts[tile.depth] || 0) + 1;
    return counts;
  }, {});
  result.geometry.reason = 'Hierarchical coarse-to-fine feature maps fused across overlapping image regions';
  result.geometry.notes = [
    `${diagnostics.length} hierarchical view${diagnostics.length === 1 ? '' : 's'} fused`,
    ...result.geometry.notes,
  ];
  result.diagnostics.hierarchy = {
    enabled: true,
    tiles: diagnostics.length,
    depthCounts,
    maxDepth,
    overlapRatio,
    maskThreshold: threshold,
    refineThreshold,
    averageRefineScore: diagnostics.length ? diagnostics.reduce((sum, tile) => sum + tile.refineScore, 0) / diagnostics.length : 0,
    uncertainty: summarizeByteMap(uncertainty, bounds, width),
    illuminationOffsets: diagnostics.map(tile => ({ id: tile.id, offset: tile.offset })),
  };
  return {
    ...result,
    featureMap: { width, height, bounds, probabilities, uncertainty, masks },
  };
}

function summarizeByteMap(values, bounds, width) {
  const histogram = new Uint32Array(256);
  let count = 0;
  let sum = 0;
  for (let y = bounds.minY; y <= bounds.maxY; y++) {
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      const value = values[y * width + x];
      histogram[value]++;
      sum += value;
      count++;
    }
  }
  const percentile = fraction => {
    const target = Math.ceil(count * fraction);
    let seen = 0;
    for (let value = 0; value < histogram.length; value++) {
      seen += histogram[value];
      if (seen >= target) return value / 255;
    }
    return 1;
  };
  return {
    mean: count ? sum / count / 255 : 0,
    p50: percentile(0.5),
    p86: percentile(0.86),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}

function buildGlobalMaps(pixels, width, height, bounds, colors, tolerance, maps) {
  for (let y = bounds.minY; y <= bounds.maxY; y++) {
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      const index = y * width + x;
      const color = pixelColor(pixels, index);
      for (const name of CLASS_NAMES) maps[name][index] = Math.round(colorLikelihood(color, colors[name], tolerance) * 255);
    }
  }
}

function seedAccumulators(maps, accumulators, weights, bounds, width) {
  for (let y = bounds.minY; y <= bounds.maxY; y++) {
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      const index = y * width + x;
      weights[index] = 1;
      for (const name of CLASS_NAMES) accumulators[name][index] = maps[name][index] / 255;
    }
  }
}

function addTileEvidence(pixels, width, height, tile, colors, tolerance, globalMaps, accumulators, weights) {
  const offset = estimateIlluminationOffset(pixels, width, tile, colors);
  const localColors = Object.fromEntries(CLASS_NAMES.map(name => [name, shiftColor(colors[name], offset)]));
  const step = Math.max(1, Math.floor(Math.max(tile.maxX - tile.minX, tile.maxY - tile.minY) / 160));
  let uncertaintySum = 0;
  let edgeSum = 0;
  let sampleCount = 0;
  for (let y = tile.minY; y <= tile.maxY; y++) {
    for (let x = tile.minX; x <= tile.maxX; x++) {
      const index = y * width + x;
      const color = pixelColor(pixels, index);
      const feather = tileWeight(x, y, tile);
      const values = [];
      for (const name of CLASS_NAMES) {
        const coarse = globalMaps[name][index] / 255;
        const local = colorLikelihood(color, localColors[name], tolerance);
        // The whole-board map is a prior, not a veto. Strong local evidence must
        // survive shadows and uneven illumination that hide it at coarse scale.
        const fused = coarse * 0.3 + local * 0.7;
        accumulators[name][index] += fused * feather;
        values.push(fused);
      }
      weights[index] += feather;
      if ((x - tile.minX) % step || (y - tile.minY) % step) continue;
      values.sort((a, b) => b - a);
      uncertaintySum += 1 - clamp(values[0] - values[1], 0, 1);
      if (x < tile.maxX && y < tile.maxY) {
        const right = pixelColor(pixels, index + 1);
        const down = pixelColor(pixels, index + width);
        edgeSum += Math.min(1, (colorDistance(color, right) + colorDistance(color, down)) / 100);
      }
      sampleCount++;
    }
  }
  const uncertainty = sampleCount ? uncertaintySum / sampleCount : 0;
  const edgeDensity = sampleCount ? edgeSum / sampleCount : 0;
  return {
    offset,
    uncertainty,
    edgeDensity,
    refineScore: clamp(uncertainty * 0.72 + edgeDensity * 0.28, 0, 1),
  };
}

function estimateIlluminationOffset(pixels, width, tile, colors) {
  const step = Math.max(1, Math.floor(Math.max(tile.maxX - tile.minX, tile.maxY - tile.minY) / 96));
  let dr = 0, dg = 0, db = 0, count = 0;
  for (let y = tile.minY; y <= tile.maxY; y += step) {
    for (let x = tile.minX; x <= tile.maxX; x += step) {
      const color = pixelColor(pixels, y * width + x);
      const substrateDistance = colorDistance(color, colors.substrate);
      if (substrateDistance > colorDistance(color, colors.copper) * 0.78
        || substrateDistance > colorDistance(color, colors.silkscreen) * 0.78) continue;
      dr += color.r - colors.substrate.r;
      dg += color.g - colors.substrate.g;
      db += color.b - colors.substrate.b;
      count++;
    }
  }
  if (!count) return { r: 0, g: 0, b: 0 };
  return {
    r: clamp(dr / count, -48, 48),
    g: clamp(dg / count, -48, 48),
    b: clamp(db / count, -48, 48),
  };
}

function splitTile(parent, overlapRatio, imageWidth, imageHeight) {
  const midX = Math.floor((parent.minX + parent.maxX) / 2);
  const midY = Math.floor((parent.minY + parent.maxY) / 2);
  const overlapX = Math.round((parent.maxX - parent.minX + 1) * overlapRatio / 2);
  const overlapY = Math.round((parent.maxY - parent.minY + 1) * overlapRatio / 2);
  const depth = parent.depth + 1;
  const raw = [
    [parent.minX, parent.minY, midX, midY],
    [midX + 1, parent.minY, parent.maxX, midY],
    [parent.minX, midY + 1, midX, parent.maxY],
    [midX + 1, midY + 1, parent.maxX, parent.maxY],
  ];
  return raw.map(([minX, minY, maxX, maxY], index) => ({
    id: `${parent.id}.${index + 1}`,
    depth,
    minX: clamp(minX - overlapX, 0, imageWidth - 1),
    minY: clamp(minY - overlapY, 0, imageHeight - 1),
    maxX: clamp(maxX + overlapX, 0, imageWidth - 1),
    maxY: clamp(maxY + overlapY, 0, imageHeight - 1),
  }));
}

function bridgeSinglePixelGaps(mask, width, height, bounds) {
  const result = Uint8Array.from(mask);
  for (let y = Math.max(1, bounds.minY); y < Math.min(height - 1, bounds.maxY); y++) {
    for (let x = Math.max(1, bounds.minX); x < Math.min(width - 1, bounds.maxX); x++) {
      const index = y * width + x;
      if (mask[index]) continue;
      if ((mask[index - 1] && mask[index + 1]) || (mask[index - width] && mask[index + width])) result[index] = 1;
    }
  }
  return result;
}

function tileWeight(x, y, tile) {
  const edge = Math.min(x - tile.minX, tile.maxX - x, y - tile.minY, tile.maxY - y);
  const ramp = Math.max(8, Math.min(tile.maxX - tile.minX, tile.maxY - tile.minY) * 0.08);
  return 0.2 + 0.8 * clamp(edge / ramp, 0, 1);
}

function colorLikelihood(color, target, tolerance) {
  if (!target) return 0;
  const sigma = Math.max(4, tolerance * 1.15);
  const distance = colorDistance(color, target);
  return Math.exp(-(distance * distance) / (2 * sigma * sigma));
}

function normalizeColor(value) {
  if (!value || ![value.r, value.g, value.b].every(Number.isFinite)) return null;
  return { r: Number(value.r), g: Number(value.g), b: Number(value.b) };
}

function shiftColor(color, offset) {
  return {
    r: clamp(color.r + offset.r, 0, 255),
    g: clamp(color.g + offset.g, 0, 255),
    b: clamp(color.b + offset.b, 0, 255),
  };
}

function colorHex(color) {
  return `#${[color.r, color.g, color.b].map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
}

function pixelColor(pixels, index) {
  return { r: pixels[index * 4], g: pixels[index * 4 + 1], b: pixels[index * 4 + 2] };
}

function colorDistance(a, b) {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
