// Builders for scrcpy v5.1 control messages (computer -> phone).
// Byte layouts mirror scrcpy app/src/control_msg.c; test/control.test.js checks them
// against the expected bytes from scrcpy's own unit tests.

export const MSG = {
  INJECT_KEYCODE: 0,
  INJECT_TEXT: 1,
  INJECT_TOUCH: 2,
  INJECT_SCROLL: 3,
  BACK_OR_SCREEN_ON: 4,
  EXPAND_NOTIFICATION_PANEL: 5,
  EXPAND_SETTINGS_PANEL: 6,
  COLLAPSE_PANELS: 7,
  GET_CLIPBOARD: 8,
  SET_CLIPBOARD: 9,
  SET_DISPLAY_POWER: 10,
  ROTATE_DEVICE: 11,
  OPEN_HARD_KEYBOARD_SETTINGS: 15,
  START_APP: 16,
  RESET_VIDEO: 17,
};

export const ACTION = { DOWN: 0, UP: 1, MOVE: 2, HOVER_MOVE: 7 };
export const BUTTON = { PRIMARY: 1, SECONDARY: 2, TERTIARY: 4, BACK: 8, FORWARD: 16 };
export const POINTER_ID_MOUSE = 0xffffffffffffffffn; // (uint64) -1
export const POINTER_ID_GENERIC_FINGER = 0xfffffffffffffffen; // (uint64) -2
export const INJECT_TEXT_MAX_LENGTH = 300;

const encoder = new TextEncoder();

/** UTF-8 encode, truncated to maxBytes without splitting a character. */
export function utf8Truncated(text, maxBytes) {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return bytes;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--; // back up to a character start
  return bytes.subarray(0, end);
}

export function floatToU16fp(f) {
  let u = Math.floor(f * 65536);
  if (u >= 0xffff) u = 0xffff;
  return Math.max(0, u);
}

export function floatToI16fp(f) {
  let i = Math.trunc(f * 32768);
  if (i >= 0x7fff) i = 0x7fff;
  if (i < -0x8000) i = -0x8000;
  return i;
}

function writePosition(view, offset, { x, y, width, height }) {
  view.setInt32(offset, Math.round(x));
  view.setInt32(offset + 4, Math.round(y));
  view.setUint16(offset + 8, width);
  view.setUint16(offset + 10, height);
}

export function injectKeycode(action, keycode, repeat = 0, metaState = 0) {
  const buf = new Uint8Array(14);
  const v = new DataView(buf.buffer);
  v.setUint8(0, MSG.INJECT_KEYCODE);
  v.setUint8(1, action);
  v.setUint32(2, keycode);
  v.setUint32(6, repeat);
  v.setUint32(10, metaState);
  return buf;
}

export function injectText(text) {
  const payload = utf8Truncated(text, INJECT_TEXT_MAX_LENGTH);
  const buf = new Uint8Array(5 + payload.length);
  const v = new DataView(buf.buffer);
  v.setUint8(0, MSG.INJECT_TEXT);
  v.setUint32(1, payload.length);
  buf.set(payload, 5);
  return buf;
}

/** position: {x, y, width, height} where width/height is the current video size. */
export function injectTouch(action, pointerId, position, pressure, actionButton, buttons) {
  const buf = new Uint8Array(32);
  const v = new DataView(buf.buffer);
  v.setUint8(0, MSG.INJECT_TOUCH);
  v.setUint8(1, action);
  v.setBigUint64(2, BigInt.asUintN(64, pointerId));
  writePosition(v, 10, position);
  v.setUint16(22, floatToU16fp(pressure));
  v.setUint32(24, actionButton);
  v.setUint32(28, buttons);
  return buf;
}

/** hscroll/vscroll are in "wheel notches", accepted range [-16, 16]. */
export function injectScroll(position, hscroll, vscroll, buttons = 0) {
  const buf = new Uint8Array(21);
  const v = new DataView(buf.buffer);
  const norm = (s) => Math.min(1, Math.max(-1, s / 16));
  v.setUint8(0, MSG.INJECT_SCROLL);
  writePosition(v, 1, position);
  v.setInt16(13, floatToI16fp(norm(hscroll)));
  v.setInt16(15, floatToI16fp(norm(vscroll)));
  v.setUint32(17, buttons);
  return buf;
}

export function backOrScreenOn(action) {
  return Uint8Array.of(MSG.BACK_OR_SCREEN_ON, action);
}

export const COPY_KEY = { NONE: 0, COPY: 1, CUT: 2 };

export function getClipboard(copyKey = COPY_KEY.NONE) {
  return Uint8Array.of(MSG.GET_CLIPBOARD, copyKey);
}

export const CLIPBOARD_TEXT_MAX_LENGTH = (1 << 18) - 14;

export function setClipboard(sequence, text, paste) {
  const payload = utf8Truncated(text, CLIPBOARD_TEXT_MAX_LENGTH);
  const buf = new Uint8Array(14 + payload.length);
  const v = new DataView(buf.buffer);
  v.setUint8(0, MSG.SET_CLIPBOARD);
  v.setBigUint64(1, BigInt(sequence));
  v.setUint8(9, paste ? 1 : 0);
  v.setUint32(10, payload.length);
  buf.set(payload, 14);
  return buf;
}

export function setDisplayPower(on) {
  return Uint8Array.of(MSG.SET_DISPLAY_POWER, on ? 1 : 0);
}

/** Messages with no payload: panels, rotate, reset video. */
export function simple(type) {
  return Uint8Array.of(type);
}
