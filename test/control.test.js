// Expected bytes are copied from scrcpy v5.1 app/tests/test_control_msg_serialize.c.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as c from '../src/renderer/device/control.js';

const bytes = (u8) => [...u8];

test('inject keycode', () => {
  // UP, ENTER (66), repeat 5, SHIFT_ON | SHIFT_LEFT_ON
  assert.deepEqual(bytes(c.injectKeycode(1, 66, 5, 0x41)), [0, 0x01, 0, 0, 0, 0x42, 0, 0, 0, 5, 0, 0, 0, 0x41]);
});

test('inject text', () => {
  const msg = c.injectText('hello, world!');
  assert.equal(msg.length, 18);
  assert.deepEqual(bytes(msg.subarray(0, 5)), [1, 0, 0, 0, 0x0d]);
  assert.equal(Buffer.from(msg.subarray(5)).toString(), 'hello, world!');
});

test('inject text is truncated to 300 bytes', () => {
  const msg = c.injectText('a'.repeat(400));
  assert.equal(msg.length, 5 + 300);
  assert.deepEqual(bytes(msg.subarray(0, 5)), [1, 0, 0, 0x01, 0x2c]);
});

test('truncation never splits a UTF-8 character', () => {
  const t = c.utf8Truncated('aé', 2); // é is 2 bytes
  assert.deepEqual(bytes(t), [0x61]);
});

test('inject touch event', () => {
  const msg = c.injectTouch(0, 0x1234567887654321n, { x: 100, y: 200, width: 1080, height: 1920 }, 1.0, 1, 1);
  assert.deepEqual(bytes(msg), [
    2, 0x00,
    0x12, 0x34, 0x56, 0x78, 0x87, 0x65, 0x43, 0x21,
    0x00, 0x00, 0x00, 0x64, 0x00, 0x00, 0x00, 0xc8,
    0x04, 0x38, 0x07, 0x80,
    0xff, 0xff,
    0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
  ]);
});

test('mouse pointer id is uint64 -1', () => {
  const msg = c.injectTouch(0, c.POINTER_ID_MOUSE, { x: 0, y: 0, width: 1, height: 1 }, 0, 0, 0);
  assert.deepEqual(bytes(msg.subarray(2, 10)), new Array(8).fill(0xff));
});

test('inject scroll event', () => {
  const msg = c.injectScroll({ x: 260, y: 1026, width: 1080, height: 1920 }, 16, -16, 1);
  assert.deepEqual(bytes(msg), [
    3,
    0x00, 0x00, 0x01, 0x04, 0x00, 0x00, 0x04, 0x02,
    0x04, 0x38, 0x07, 0x80,
    0x7f, 0xff,
    0x80, 0x00,
    0x00, 0x00, 0x00, 0x01,
  ]);
});

test('back or screen on', () => {
  assert.deepEqual(bytes(c.backOrScreenOn(1)), [4, 1]);
});

test('panels, rotate', () => {
  assert.deepEqual(bytes(c.simple(c.MSG.EXPAND_NOTIFICATION_PANEL)), [5]);
  assert.deepEqual(bytes(c.simple(c.MSG.EXPAND_SETTINGS_PANEL)), [6]);
  assert.deepEqual(bytes(c.simple(c.MSG.COLLAPSE_PANELS)), [7]);
  assert.deepEqual(bytes(c.simple(c.MSG.ROTATE_DEVICE)), [11]);
});

test('get clipboard', () => {
  assert.deepEqual(bytes(c.getClipboard(c.COPY_KEY.COPY)), [8, 1]);
});

test('set clipboard', () => {
  const msg = c.setClipboard(0x0102030405060708n, 'hello, world!', true);
  assert.equal(msg.length, 27);
  assert.deepEqual(bytes(msg.subarray(0, 14)), [9, 1, 2, 3, 4, 5, 6, 7, 8, 1, 0, 0, 0, 0x0d]);
  assert.equal(Buffer.from(msg.subarray(14)).toString(), 'hello, world!');
});

test('set display power', () => {
  assert.deepEqual(bytes(c.setDisplayPower(true)), [10, 1]);
});
