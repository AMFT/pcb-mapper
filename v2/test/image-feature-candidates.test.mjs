import test from 'node:test';
import assert from 'node:assert/strict';
import { detectImageFeatureCandidates } from '../public/js/image-feature-candidates.mjs';

test('detectImageFeatureCandidates finds drilled, copper, silk, and outline regions', () => {
  const width = 120;
  const height = 100;
  const data = new Uint8ClampedArray(width * height * 4);
  const paint = (x, y, w, h, color) => {
    for (let py = y; py < y + h; py++) for (let px = x; px < x + w; px++) {
      const index = (py * width + px) * 4;
      data[index] = color[0];
      data[index + 1] = color[1];
      data[index + 2] = color[2];
      data[index + 3] = 255;
    }
  };
  paint(0, 0, width, height, [255, 255, 255]);
  paint(10, 10, 100, 80, [26, 0, 31]);
  paint(20, 55, 70, 4, [127, 9, 89]);
  paint(25, 25, 5, 5, [158, 158, 158]);
  paint(85, 70, 5, 5, [158, 158, 158]);
  paint(91, 21, 9, 9, [127, 9, 89]);
  paint(94, 24, 3, 3, [26, 0, 31]);
  paint(45, 30, 24, 2, [255, 255, 255]);

  const result = detectImageFeatureCandidates({ data }, width, height);
  assert.equal(result.geometry.imageVisible, true);
  assert.equal(result.geometry.holes.length, 3);
  assert.ok(result.geometry.holes.some(hole => hole.type === 'via'));
  assert.ok(result.geometry.traces.length >= 1);
  assert.ok(result.geometry.silkscreen.length >= 1);
  assert.equal(result.geometry.outline.length, 4);
});

test('manual feature colors isolate copper from a competing board color', () => {
  const width = 100;
  const height = 80;
  const data = new Uint8ClampedArray(width * height * 4);
  const paint = (x, y, w, h, color) => {
    for (let py = y; py < y + h; py++) for (let px = x; px < x + w; px++) {
      const index = (py * width + px) * 4;
      data[index] = color[0]; data[index + 1] = color[1]; data[index + 2] = color[2]; data[index + 3] = 255;
    }
  };
  paint(0, 0, width, height, [255, 255, 255]);
  paint(8, 8, 84, 64, [26, 0, 31]);
  paint(15, 15, 35, 20, [20, 80, 180]);
  paint(15, 55, 70, 4, [139, 7, 95]);

  const result = detectImageFeatureCandidates({ data }, width, height, {
    copperColor: '#8b075f',
    substrateColor: '#1a001f',
    colorTolerance: 8,
  });
  assert.equal(result.geometry.traces.length, 1);
  assert.ok(result.geometry.traces[0].points.every(point => point.y > 0.6));
  assert.equal(result.diagnostics.calibration.copper, true);
  assert.equal(result.diagnostics.calibration.substrate, true);
});

test('silkscreen candidates reject board-sized bright regions', () => {
  const width = 80;
  const height = 60;
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  for (let y = 5; y < 55; y++) for (let x = 5; x < 75; x++) {
    const index = (y * width + x) * 4;
    data[index] = 26; data[index + 1] = 0; data[index + 2] = 31;
  }
  for (let y = 10; y < 45; y++) for (let x = 10; x < 70; x++) {
    const index = (y * width + x) * 4;
    data[index] = 255; data[index + 1] = 255; data[index + 2] = 255;
  }
  const result = detectImageFeatureCandidates({ data }, width, height, { silkscreenColor: '#ffffff', colorTolerance: 6 });
  assert.equal(result.geometry.silkscreen.length, 0);
});
