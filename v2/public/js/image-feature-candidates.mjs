import { binaryMaskToTraces } from './sam2-geometry.mjs';

export function detectImageFeatureCandidates(imageData, width, height, options = {}) {
  const pixels = imageData?.data || imageData;
  if (!pixels || pixels.length < width * height * 4) throw new Error('Image pixel data was missing or incomplete');
  const background = cornerColor(pixels, width, height);
  const bounds = normalizeBounds(options.bounds, width, height)
    || (options.fullFrame ? { minX: 0, minY: 0, maxX: width - 1, maxY: height - 1 } : contentBounds(pixels, width, height, background, options.backgroundDistance || 28));
  if (!bounds) return emptyResult('No board-sized foreground region was found');

  const palette = dominantPalette(pixels, width, bounds);
  const configuredSubstrate = parseColor(options.substrateColor);
  const configuredCopper = parseColor(options.copperColor);
  const configuredSilk = parseColor(options.silkscreenColor);
  const substrate = configuredSubstrate || palette[0] || { r: 32, g: 32, b: 32, count: 1 };
  const copper = configuredCopper || chooseCopperColor(palette, substrate);
  const colorTolerance = clamp(Number(options.colorTolerance) || 30, 6, 110);
  const boardWidth = bounds.maxX - bounds.minX + 1;
  const boardHeight = bounds.maxY - bounds.minY + 1;
  const boardArea = boardWidth * boardHeight;
  const neutralThreshold = Math.max(100, luminance(substrate) + 55);

  const suppliedMasks = options.featureMasks || {};
  const brightMask = validMask(suppliedMasks.silkscreen, width, height) || new Uint8Array(width * height);
  const darkMask = validMask(suppliedMasks.substrate, width, height) || new Uint8Array(width * height);
  const copperMask = validMask(suppliedMasks.copper, width, height) || new Uint8Array(width * height);
  const buildBright = !validMask(suppliedMasks.silkscreen, width, height);
  const buildDark = !validMask(suppliedMasks.substrate, width, height);
  const buildCopper = !validMask(suppliedMasks.copper, width, height);
  const copperTolerance = configuredCopper ? colorTolerance : (copper ? Math.max(22, colorDistance(copper, substrate) * 0.36) : 0);
  for (let y = bounds.minY; y <= bounds.maxY; y++) {
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      const index = y * width + x;
      const color = pixelColor(pixels, index);
      const sat = saturation(color);
      if (buildBright && (configuredSilk
        ? colorDistance(color, configuredSilk) <= colorTolerance
        : luminance(color) >= neutralThreshold && sat <= 0.32)) brightMask[index] = 1;
      if (buildDark && colorDistance(color, substrate) <= 14) darkMask[index] = 1;
      if (buildCopper && copper && colorDistance(color, copper) <= copperTolerance
        && (configuredCopper || colorDistance(color, copper) < colorDistance(color, substrate) * 0.82)) copperMask[index] = 1;
    }
  }

  const brightComponents = connectedComponents(brightMask, width, height, bounds, 4);
  const darkComponents = connectedComponents(darkMask, width, height, bounds, 4);
  const copperComponents = connectedComponents(copperMask, width, height, bounds, 8);
  const minHoleArea = Math.max(12, boardArea * 0.000004);
  const maxHoleSize = Math.max(boardWidth, boardHeight) * 0.065;
  const holes = [];
  const silkComponents = [];
  for (const component of brightComponents) {
    const aspect = component.width / component.height;
    const compact = aspect >= 0.42 && aspect <= 2.4 && component.fill >= 0.68;
    const sized = component.area >= minHoleArea && Math.max(component.width, component.height) <= maxHoleSize;
    if (compact && sized) holes.push({
      x: component.cx / width,
      y: component.cy / height,
      type: component.area < boardArea * 0.00018 ? 'via' : 'through-hole',
      label: `drill ${holes.length + 1}`,
      confidence: Math.min(0.98, 0.68 + component.fill * 0.3),
      w: component.width / width,
      h: component.height / height,
    });
    else if (component.area >= Math.max(18, boardArea * 0.000003)
      && component.area <= boardArea * 0.08
      && component.width <= boardWidth * 0.75
      && component.height <= boardHeight * 0.35) silkComponents.push(component);
  }
  const maxViaSize = Math.max(boardWidth, boardHeight) * 0.03;
  for (const component of darkComponents) {
    const aspect = component.width / component.height;
    const compact = aspect >= 0.5 && aspect <= 2 && component.fill >= 0.68;
    const sized = component.area >= Math.max(5, boardArea * 0.0000015) && Math.max(component.width, component.height) <= maxViaSize;
    if (!compact || !sized || surroundingMaskFraction(component, copperMask, width, height, 4) < 0.18) continue;
    const duplicate = holes.some(hole => Math.hypot(hole.x * width - component.cx, hole.y * height - component.cy) <= Math.max(5, Math.max(component.width, component.height)));
    if (!duplicate) holes.push({
      x: component.cx / width,
      y: component.cy / height,
      type: 'via',
      label: `via ${holes.length + 1}`,
      confidence: 0.84,
      w: component.width / width,
      h: component.height / height,
    });
  }

  const eligibleCopper = copperComponents
    .filter(component => component.area >= Math.max(30, boardArea * 0.000012))
    .sort((a, b) => b.area - a.area)
    .slice(0, 256);
  const traces = configuredCopper
    ? binaryMaskToTraces(copperMask, width, height, { maxGrid: 384, maxTraces: 384, confidence: 0.94 })
    : eligibleCopper.map((component, index) => ({
        points: componentPromptPoints(component, width, height),
        width: Math.max(1 / width, Math.min(component.width, component.height) / Math.max(width, height)),
        label: `copper region ${index + 1}`,
        confidence: 0.78,
        box: [component.minX / width, component.minY / height, component.maxX / width, component.maxY / height],
      }));

  const silkscreen = silkComponents
    .sort((a, b) => b.area - a.area)
    .slice(0, 256)
    .map((component, index) => ({
      x: component.cx / width,
      y: component.cy / height,
      w: component.width / width,
      h: component.height / height,
      text: `silkscreen region ${index + 1}`,
      angle: 0,
      confidence: 0.76,
    }));

  const outline = [
    { x: bounds.minX / width, y: bounds.minY / height },
    { x: bounds.maxX / width, y: bounds.minY / height },
    { x: bounds.maxX / width, y: bounds.maxY / height },
    { x: bounds.minX / width, y: bounds.maxY / height },
  ];
  return {
    geometry: {
      imageVisible: true,
      reason: 'Pixel candidates extracted from the complete image',
      holes,
      pads: [],
      traces,
      silkscreen,
      outline,
      notes: [
        `${holes.length} compact drilled region${holes.length === 1 ? '' : 's'} found`,
        `${traces.length} connected copper region${traces.length === 1 ? '' : 's'} found`,
        `${silkscreen.length} non-compact bright region${silkscreen.length === 1 ? '' : 's'} found`,
      ],
    },
    diagnostics: {
      bounds,
      background,
      substrate,
      copper,
      silkscreen: configuredSilk,
      calibration: {
        substrate: !!configuredSubstrate,
        copper: !!configuredCopper,
        silkscreen: !!configuredSilk,
        colorTolerance,
      },
      brightComponents: brightComponents.length,
      darkComponents: darkComponents.length,
      copperComponents: copperComponents.length,
      directCopperTraces: configuredCopper ? traces.length : 0,
      fusedFeatureMasks: !buildBright || !buildDark || !buildCopper,
    },
  };
}

function surroundingMaskFraction(component, mask, width, height, margin) {
  const minX = Math.max(0, component.minX - margin);
  const minY = Math.max(0, component.minY - margin);
  const maxX = Math.min(width - 1, component.maxX + margin);
  const maxY = Math.min(height - 1, component.maxY + margin);
  let total = 0;
  let matches = 0;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (x > component.minX && x < component.maxX && y > component.minY && y < component.maxY) continue;
      total++;
      if (mask[y * width + x]) matches++;
    }
  }
  return total ? matches / total : 0;
}

function emptyResult(reason) {
  return {
    geometry: { imageVisible: false, reason, holes: [], pads: [], traces: [], silkscreen: [], outline: [], notes: [reason] },
    diagnostics: { bounds: null, brightComponents: 0, copperComponents: 0 },
  };
}

function cornerColor(pixels, width, height) {
  const points = [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]];
  const colors = points.map(([x, y]) => pixelColor(pixels, y * width + x));
  return {
    r: Math.round(colors.reduce((sum, color) => sum + color.r, 0) / colors.length),
    g: Math.round(colors.reduce((sum, color) => sum + color.g, 0) / colors.length),
    b: Math.round(colors.reduce((sum, color) => sum + color.b, 0) / colors.length),
  };
}

function contentBounds(pixels, width, height, background, threshold) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (pixels[index * 4 + 3] < 24 || colorDistance(pixelColor(pixels, index), background) <= threshold) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return maxX >= minX && maxY >= minY ? { minX, minY, maxX, maxY } : null;
}

function dominantPalette(pixels, width, bounds) {
  const bins = new Map();
  const step = Math.max(1, Math.floor(Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) / 900));
  for (let y = bounds.minY; y <= bounds.maxY; y += step) {
    for (let x = bounds.minX; x <= bounds.maxX; x += step) {
      const color = pixelColor(pixels, y * width + x);
      const key = `${color.r >> 4},${color.g >> 4},${color.b >> 4}`;
      const bin = bins.get(key) || { r: 0, g: 0, b: 0, count: 0 };
      bin.r += color.r;
      bin.g += color.g;
      bin.b += color.b;
      bin.count++;
      bins.set(key, bin);
    }
  }
  return [...bins.values()]
    .map(bin => ({ r: bin.r / bin.count, g: bin.g / bin.count, b: bin.b / bin.count, count: bin.count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 32);
}

function chooseCopperColor(palette, substrate) {
  const candidates = palette.filter(color =>
    color !== substrate && colorDistance(color, substrate) >= 24 && saturation(color) >= 0.22 && luminance(color) >= luminance(substrate) + 14,
  );
  return candidates.sort((a, b) => copperScore(b, substrate) - copperScore(a, substrate))[0] || null;
}

function copperScore(color, substrate) {
  return Math.sqrt(color.count) * colorDistance(color, substrate) * (0.5 + saturation(color));
}

function connectedComponents(mask, width, height, bounds, connectivity) {
  const seen = new Uint8Array(mask.length);
  const components = [];
  const directions = connectivity === 8
    ? [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]
    : [[0, -1], [-1, 0], [1, 0], [0, 1]];
  for (let y = bounds.minY; y <= bounds.maxY; y++) {
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      const start = y * width + x;
      if (!mask[start] || seen[start]) continue;
      const queue = [start];
      const points = [];
      seen[start] = 1;
      let minX = x, maxX = x, minY = y, maxY = y, sumX = 0, sumY = 0;
      for (let cursor = 0; cursor < queue.length; cursor++) {
        const index = queue[cursor];
        const px = index % width;
        const py = Math.floor(index / width);
        points.push(index);
        sumX += px;
        sumY += py;
        minX = Math.min(minX, px); maxX = Math.max(maxX, px);
        minY = Math.min(minY, py); maxY = Math.max(maxY, py);
        for (const [dx, dy] of directions) {
          const nx = px + dx;
          const ny = py + dy;
          if (nx < bounds.minX || nx > bounds.maxX || ny < bounds.minY || ny > bounds.maxY) continue;
          const next = ny * width + nx;
          if (!seen[next] && mask[next]) { seen[next] = 1; queue.push(next); }
        }
      }
      const area = points.length;
      const componentWidth = maxX - minX + 1;
      const componentHeight = maxY - minY + 1;
      components.push({
        area, points, minX, minY, maxX, maxY,
        width: componentWidth, height: componentHeight,
        cx: sumX / area, cy: sumY / area,
        fill: area / (componentWidth * componentHeight),
      });
    }
  }
  return components;
}

function componentPromptPoints(component, width, height) {
  const targets = [
    { x: component.cx, y: component.cy },
    { x: component.minX, y: component.cy },
    { x: component.maxX, y: component.cy },
    { x: component.cx, y: component.minY },
    { x: component.cx, y: component.maxY },
  ];
  return targets.map(target => {
    let best = component.points[0];
    let bestDistance = Infinity;
    for (const index of component.points) {
      const x = index % width;
      const y = Math.floor(index / width);
      const distance = Math.hypot(x - target.x, y - target.y);
      if (distance < bestDistance) { best = index; bestDistance = distance; }
    }
    return { x: (best % width) / width, y: Math.floor(best / width) / height };
  }).filter((point, index, all) => all.findIndex(other => Math.hypot(other.x - point.x, other.y - point.y) < 0.0001) === index);
}

function pixelColor(pixels, index) {
  return { r: pixels[index * 4], g: pixels[index * 4 + 1], b: pixels[index * 4 + 2] };
}

function colorDistance(a, b) {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function luminance(color) {
  return color.r * 0.2126 + color.g * 0.7152 + color.b * 0.0722;
}

function saturation(color) {
  const max = Math.max(color.r, color.g, color.b);
  const min = Math.min(color.r, color.g, color.b);
  return max ? (max - min) / max : 0;
}

function parseColor(value) {
  if (!value) return null;
  if (typeof value === 'object' && [value.r, value.g, value.b].every(Number.isFinite)) return value;
  const match = String(value).trim().match(/^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i);
  return match ? { r: parseInt(match[1], 16), g: parseInt(match[2], 16), b: parseInt(match[3], 16) } : null;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function validMask(mask, width, height) {
  return mask && typeof mask.length === 'number' && mask.length === width * height ? mask : null;
}

function normalizeBounds(value, width, height) {
  if (!value) return null;
  const minX = clamp(Math.floor(Number(value.minX)), 0, width - 1);
  const minY = clamp(Math.floor(Number(value.minY)), 0, height - 1);
  const maxX = clamp(Math.ceil(Number(value.maxX)), minX, width - 1);
  const maxY = clamp(Math.ceil(Number(value.maxY)), minY, height - 1);
  return [minX, minY, maxX, maxY].every(Number.isFinite) ? { minX, minY, maxX, maxY } : null;
}
