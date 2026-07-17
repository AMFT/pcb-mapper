import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnalysisTiles, mapTileGeometryToImage, mergeAnalysisGeometry } from '../public/js/analysis-tiles.mjs';

test('createAnalysisTiles covers a full board with overlapping edge tiles', () => {
  const tiles = createAnalysisTiles(2000, 2200, { tileSize: 1280, overlap: 192 });
  assert.equal(tiles.length, 4);
  assert.ok(tiles.some(tile => tile.x === 0 && tile.y === 0));
  assert.ok(tiles.some(tile => tile.x + tile.width === 2000 && tile.y + tile.height === 2200));
  const topRow = tiles.filter(tile => tile.row === 0).sort((a, b) => a.x - b.x);
  assert.ok(topRow[0].x + topRow[0].width > topRow[1].x);
});

test('tile geometry maps to full-image coordinates', () => {
  const tile = { x: 1000, y: 1200, width: 1000, height: 1000, imageWidth: 2000, imageHeight: 2200 };
  const mapped = mapTileGeometryToImage({
    holes: [{ x: 0.5, y: 0.5 }],
    pads: [{ x: 0.25, y: 0.25, w: 0.1, h: 0.2 }],
    traces: [{ points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], width: 0.02 }],
  }, tile);
  assert.deepEqual(mapped.holes[0], { x: 0.75, y: 1700 / 2200 });
  assert.equal(mapped.pads[0].w, 0.05);
  assert.equal(mapped.traces[0].points[1].x, 1);
});

test('mergeAnalysisGeometry deduplicates overlap detections', () => {
  const merged = mergeAnalysisGeometry([
    { imageVisible: true, holes: [{ x: 0.4, y: 0.5, confidence: 0.6 }], pads: [], traces: [], silkscreen: [], outline: [], notes: [] },
    { imageVisible: true, holes: [{ x: 0.405, y: 0.503, confidence: 0.9 }], pads: [], traces: [], silkscreen: [], outline: [], notes: [] },
  ]);
  assert.equal(merged.holes.length, 1);
  assert.equal(merged.holes[0].confidence, 0.9);
});
