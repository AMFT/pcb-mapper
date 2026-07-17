import test from 'node:test';
import assert from 'node:assert/strict';
import { analysisSideForLayer, normalizeAnalysisSide, recommendationSide } from '../public/js/analysis-side.mjs';

test('top and bottom layer selections drive the analysis side', () => {
  assert.equal(analysisSideForLayer('top', 'bottom'), 'top');
  assert.equal(analysisSideForLayer('bottom', 'top'), 'bottom');
  assert.equal(analysisSideForLayer('both', 'bottom'), 'bottom');
});

test('recommendations retain the side that produced them', () => {
  assert.equal(recommendationSide({ side: 'top' }, 'bottom', 'bottom'), 'top');
  assert.equal(recommendationSide(null, 'bottom', 'top'), 'bottom');
  assert.equal(normalizeAnalysisSide('invalid'), 'top');
});
