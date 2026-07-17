import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalizeAnalysisGeometry } from '../public/js/analysis-geometry.mjs';

test('normalizes pixel coordinates and common aliases', () => {
  const result = canonicalizeAnalysisGeometry({
    image_width: 1000,
    image_height: 500,
    vias: [{ center: [250, 100], confidence: 83 }],
    tracks: [{ path: [[0, 0], [1000, 500]], thickness: 10 }],
    board_outline: { points: [[0, 0], [1000, 0], [1000, 500], [0, 500]] },
  });

  assert.deepEqual(result.geometry.holes[0], {
    x: 0.25, y: 0.2, type: 'via', label: '', confidence: 0.83,
  });
  assert.deepEqual(result.geometry.traces[0].points, [{ x: 0, y: 0 }, { x: 1, y: 1 }]);
  assert.equal(result.geometry.traces[0].width, 0.01);
  assert.equal(result.geometry.outline.length, 4);
  assert.equal(result.diagnostics.acceptedTotal, 3);
});

test('accepts normalized coordinates and reports rejected geometry', () => {
  const result = canonicalizeAnalysisGeometry({
    pads: [{ x: 0.5, y: 0.25, w: 0.1, h: 0.05 }],
    traces: [{ points: [{ x: 0.1, y: 0.1 }] }],
    silkscreen: [{ text: '', x: 0.2, y: 0.3 }],
  }, { width: 800, height: 600 });

  assert.equal(result.geometry.pads.length, 1);
  assert.equal(result.geometry.traces.length, 0);
  assert.equal(result.geometry.silkscreen.length, 0);
  assert.equal(result.diagnostics.rejectedTotal, 2);
  assert.match(result.diagnostics.rejected[0].reason, /two valid points/);
});

test('converts bounding boxes into pad centers and dimensions', () => {
  const result = canonicalizeAnalysisGeometry({
    pads: [{ bbox: [100, 50, 300, 150], label: 'P1' }],
  }, { width: 1000, height: 500 });

  assert.deepEqual(result.geometry.pads[0], {
    x: 0.2, y: 0.2, w: 0.2, h: 0.2, label: 'P1', confidence: 0.5,
  });
});
