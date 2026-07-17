import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSam2Prompts, decodeSam2Rle, sam2MasksToGeometry } from '../public/js/sam2-geometry.mjs';

function encode(mask, width, height) {
  const counts = [];
  let value = 0;
  let run = 0;
  for (const pixel of mask) {
    if (pixel === value) run++;
    else {
      counts.push(run);
      value = pixel;
      run = 1;
    }
  }
  counts.push(run);
  return { size: [height, width], counts, order: 'C' };
}

test('buildSam2Prompts emits normalized labeled prompts', () => {
  const result = buildSam2Prompts({
    holes: [{ x: 0.2, y: 0.3, type: 'via', confidence: 0.8 }],
    pads: [{ x: 0.5, y: 0.5, w: 0.1, h: 0.05 }],
    traces: [{ points: [{ x: 0.1, y: 0.8 }, { x: 0.9, y: 0.8 }], width: 0.01 }],
    silkscreen: [{ x: 0.4, y: 0.2, text: 'R1' }],
    outline: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
  });
  assert.deepEqual(result.prompts.map(prompt => prompt.label), ['via', 'pad', 'copper_trace', 'silkscreen', 'board_outline']);
  assert.ok(result.prompts.every(prompt => prompt.box.every(value => value >= 0 && value <= 1)));
  assert.equal(result.seeds.length, result.prompts.length);
});

test('buildSam2Prompts supports boards with more than 128 drilled features', () => {
  const holes = Array.from({ length: 140 }, (_, index) => ({
    x: (index % 14 + 0.5) / 14,
    y: (Math.floor(index / 14) + 0.5) / 10,
    type: 'through-hole',
  }));
  const result = buildSam2Prompts({ holes }, { maxPrompts: 512 });
  assert.equal(result.prompts.length, 140);
});

test('decodeSam2Rle decodes row-major masks', () => {
  const source = Uint8Array.from([0, 1, 1, 0, 0, 1]);
  const decoded = decodeSam2Rle(encode(source, 3, 2));
  assert.equal(decoded.width, 3);
  assert.equal(decoded.height, 2);
  assert.deepEqual([...decoded.mask], [...source]);
});

test('decodeSam2Rle treats COCO RLE as column-major', () => {
  const rowMajor = Uint8Array.from([0, 1, 0, 1, 1, 0]);
  const fortran = Uint8Array.from([0, 0, 1, 1, 1, 0]);
  const decoded = decodeSam2Rle({ ...encode(fortran, 2, 3), format: 'coco-rle', order: undefined });
  assert.deepEqual([...decoded.mask], [...rowMajor]);
});

test('sam2MasksToGeometry converts masks to PCB geometry', () => {
  const width = 20;
  const height = 12;
  const masks = [];
  const rectangle = (x0, y0, x1, y1) => {
    const mask = new Uint8Array(width * height);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) mask[y * width + x] = 1;
    return mask;
  };
  const diagonal = new Uint8Array(width * height);
  for (let x = 2; x < 18; x++) {
    const y = Math.round(2 + x * 0.35);
    diagonal[y * width + x] = 1;
    if (y + 1 < height) diagonal[(y + 1) * width + x] = 1;
  }
  masks.push({ prompt_id: 'holes-1', score: 0.95, rle: encode(rectangle(3, 3, 5, 5), width, height) });
  masks.push({ prompt_id: 'pads-1', score: 0.9, rle: encode(rectangle(8, 2, 12, 4), width, height) });
  masks.push({ prompt_id: 'traces-1', score: 0.92, rle: encode(diagonal, width, height) });
  masks.push({ prompt_id: 'silkscreen-1', score: 0.85, rle: encode(rectangle(14, 1, 18, 3), width, height) });
  masks.push({ prompt_id: 'outline-1', score: 0.99, rle: encode(rectangle(1, 1, 18, 10), width, height) });

  const seeds = [
    { id: 'holes-1', kind: 'holes', type: 'via', label: 'V1', confidence: 0.8 },
    { id: 'pads-1', kind: 'pads', label: 'P1', confidence: 0.8 },
    { id: 'traces-1', kind: 'traces', label: 'N1', confidence: 0.8 },
    { id: 'silkscreen-1', kind: 'silkscreen', text: 'R1', confidence: 0.8 },
    { id: 'outline-1', kind: 'outline', confidence: 0.8 },
  ];
  const result = sam2MasksToGeometry({ masks }, seeds, { width, height });
  assert.equal(result.geometry.holes.length, 1);
  assert.equal(result.geometry.pads.length, 1);
  assert.equal(result.geometry.traces.length, 1);
  assert.ok(result.geometry.traces[0].points.length >= 2);
  assert.equal(result.geometry.silkscreen[0].text, 'R1');
  assert.ok(result.geometry.outline.length >= 3);
  assert.equal(result.diagnostics.rejected.length, 0);
});

test('sam2MasksToGeometry preserves branches from a connected copper mask', () => {
  const width = 80;
  const height = 80;
  const mask = new Uint8Array(width * height);
  const paint = (x, y) => {
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (x + dx >= 0 && x + dx < width && y + dy >= 0 && y + dy < height) mask[(y + dy) * width + x + dx] = 1;
    }
  };
  for (let y = 15; y <= 45; y++) paint(40, y);
  for (let step = 0; step <= 25; step++) {
    paint(40 - step, 45 + step);
    paint(40 + step, 45 + step);
  }
  const result = sam2MasksToGeometry(
    { masks: [{ prompt_id: 'traces-1', score: 0.95, rle: encode(mask, width, height) }] },
    [{ id: 'traces-1', kind: 'traces', label: 'branch', confidence: 0.9 }],
    { width, height },
  );
  assert.ok(result.geometry.traces.length >= 3);
  assert.ok(result.geometry.traces.every(trace => trace.points.length >= 2));
});

test('hole geometry remains anchored to its image candidate', () => {
  const width = 100;
  const height = 100;
  const mask = new Uint8Array(width * height);
  for (let y = 48; y <= 52; y++) for (let x = 52; x <= 56; x++) mask[y * width + x] = 1;
  const plan = buildSam2Prompts({ holes: [{ x: 0.5, y: 0.5, w: 0.04, h: 0.04, type: 'via' }] });
  const result = sam2MasksToGeometry(
    { masks: [{ prompt_id: plan.seeds[0].id, score: 0.95, rle: encode(mask, width, height) }] },
    plan.seeds,
    { width, height },
  );
  assert.equal(result.geometry.holes.length, 1);
  assert.equal(result.geometry.holes[0].x, 0.5);
  assert.equal(result.geometry.holes[0].y, 0.5);
});

test('silkscreen masks that expand across the board are rejected', () => {
  const width = 100;
  const height = 100;
  const mask = new Uint8Array(width * height);
  for (let y = 5; y < 95; y++) for (let x = 5; x < 95; x++) mask[y * width + x] = 1;
  const plan = buildSam2Prompts({ silkscreen: [{ x: 0.5, y: 0.5, w: 0.05, h: 0.02, text: 'R1' }] });
  const result = sam2MasksToGeometry(
    { masks: [{ prompt_id: plan.seeds[0].id, score: 0.99, rle: encode(mask, width, height) }] },
    plan.seeds,
    { width, height },
  );
  assert.equal(result.geometry.silkscreen.length, 0);
  assert.match(result.diagnostics.rejected[0].reason, /expanded far outside/);
});
