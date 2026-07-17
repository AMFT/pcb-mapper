import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeHierarchicalImage } from '../public/js/hierarchical-analysis.mjs';

function image(width, height, paintFn) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const color = paintFn(x, y);
    const index = (y * width + x) * 4;
    data[index] = color[0]; data[index + 1] = color[1]; data[index + 2] = color[2]; data[index + 3] = 255;
  }
  return { data };
}

test('hierarchical analysis fuses overlapping coarse and fine views', () => {
  const width = 160;
  const height = 120;
  const source = image(width, height, (x, y) => {
    if (x < 8 || x >= 152 || y < 8 || y >= 112) return [255, 255, 255];
    const shade = x >= 80 ? 22 : 0;
    if (y >= 57 && y <= 63) return [127 + shade, 9 + shade, 89 + shade];
    return [26 + shade, shade, 31 + shade];
  });
  const result = analyzeHierarchicalImage(source, width, height, {
    copperColor: '#7f0959',
    substrateColor: '#1a001f',
    silkscreenColor: '#ffffff',
    colorTolerance: 14,
    maxDepth: 2,
    minTileSize: 24,
    refineThreshold: 0.02,
  });
  assert.equal(result.diagnostics.hierarchy.enabled, true);
  assert.equal(result.diagnostics.hierarchy.tiles, 20);
  assert.ok(result.featureMap.masks.copper[60 * width + 30]);
  assert.ok(result.featureMap.masks.copper[60 * width + 130]);
  assert.ok(result.featureMap.uncertainty[30 * width + 30] < 32);
  assert.ok(result.featureMap.uncertainty[60 * width + 30] < 32);
  assert.ok(result.geometry.traces.some(trace => trace.points.some(point => point.x > 0.7)));
});

test('hierarchical analysis preserves a deterministic board outline', () => {
  const width = 80;
  const height = 60;
  const source = image(width, height, (x, y) => x >= 10 && x <= 69 && y >= 8 && y <= 51 ? [26, 0, 31] : [255, 255, 255]);
  const result = analyzeHierarchicalImage(source, width, height, {
    copperColor: '#7f0959', substrateColor: '#1a001f', silkscreenColor: '#ffffff', colorTolerance: 18,
  });
  assert.equal(result.geometry.outline.length, 4);
  assert.ok(result.geometry.outline[0].x > 0.1 && result.geometry.outline[0].x < 0.14);
  assert.ok(result.geometry.outline[0].y > 0.1 && result.geometry.outline[0].y < 0.16);
});
