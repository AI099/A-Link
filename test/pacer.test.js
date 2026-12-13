import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FramePacer } from '../src/renderer/device/pacer.js';

test('clean link: frames are shown on their arrival time, no added delay', () => {
  const p = new FramePacer();
  let at;
  for (let i = 0; i < 240; i++) at = p.schedule(i * 8.33, 1000 + i * 8.33);
  assert.ok(p.delay < 0.01, `delay ${p.delay}`);
  assert.ok(Math.abs(at - (1000 + 239 * 8.33)) < 0.01);
});

test('spiky link: the cushion covers the spikes and keeps frames evenly spaced', () => {
  const p = new FramePacer();
  const shown = [];
  for (let i = 0; i < 480; i++) {
    const capture = i * 8.33;
    const spike = i % 25 === 0 ? 60 : (i * 7) % 5; // 60 ms hiccup now and then, small noise otherwise
    shown.push(p.schedule(capture, 1000 + capture + spike));
  }
  // After warm-up, presentation times are evenly spaced even though arrivals were not.
  const gaps = shown.slice(240).map((t, i, a) => (i ? t - a[i - 1] : 8.33));
  for (const g of gaps) assert.ok(Math.abs(g - 8.33) < 0.5, `uneven gap ${g}`);
  assert.ok(p.delay >= 4 && p.delay <= 120, `delay ${p.delay}`);
});

test('the cushion never exceeds 120 ms', () => {
  const p = new FramePacer();
  for (let i = 0; i < 200; i++) p.schedule(i * 16, 1000 + i * 16 + (i % 2 ? 400 : 0));
  assert.ok(p.delay <= 120);
});

test('the cushion shrinks again once the link calms down', () => {
  const p = new FramePacer();
  for (let i = 0; i < 200; i++) p.schedule(i * 8, 1000 + i * 8 + (i % 10 === 0 ? 80 : 0));
  const rough = p.delay;
  for (let i = 200; i < 2000; i++) p.schedule(i * 8, 1000 + i * 8);
  assert.ok(p.delay < rough / 4, `still ${p.delay} after calm (was ${rough})`);
});
