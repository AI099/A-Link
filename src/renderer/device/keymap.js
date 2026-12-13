// Maps browser KeyboardEvent.code to Android KeyEvent keycodes.
const CODES = {
  Enter: 66, NumpadEnter: 160, Backspace: 67, Delete: 112, Tab: 61, Escape: 111, Space: 62,
  ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
  Home: 122, End: 123, PageUp: 92, PageDown: 93, Insert: 124,
  Minus: 69, Equal: 70, BracketLeft: 71, BracketRight: 72, Backslash: 73,
  Semicolon: 74, Quote: 75, Comma: 55, Period: 56, Slash: 76, Backquote: 68,
  ShiftLeft: 59, ShiftRight: 60, ControlLeft: 113, ControlRight: 114,
  AltLeft: 57, AltRight: 58, MetaLeft: 117, MetaRight: 118, CapsLock: 115,
  AudioVolumeUp: 24, AudioVolumeDown: 25, AudioVolumeMute: 164,
  MediaPlayPause: 85, MediaTrackNext: 87, MediaTrackPrevious: 88,
};
for (let i = 0; i < 26; i++) CODES[`Key${String.fromCharCode(65 + i)}`] = 29 + i;
for (let i = 0; i < 10; i++) {
  CODES[`Digit${i}`] = 7 + i;
  CODES[`Numpad${i}`] = 144 + i;
}
for (let i = 1; i <= 12; i++) CODES[`F${i}`] = 130 + i;

export const KEYCODE = { HOME: 3, BACK: 4, POWER: 26, MENU: 82, APP_SWITCH: 187, VOLUME_UP: 24, VOLUME_DOWN: 25 };

export function androidKeycode(code) {
  return CODES[code];
}

const META = {
  SHIFT_ON: 0x1, SHIFT_LEFT_ON: 0x40,
  ALT_ON: 0x2, ALT_LEFT_ON: 0x10,
  CTRL_ON: 0x1000, CTRL_LEFT_ON: 0x2000,
  META_ON: 0x10000, META_LEFT_ON: 0x20000,
  CAPS_LOCK_ON: 0x100000,
};

export function metaState(e) {
  let m = 0;
  if (e.shiftKey) m |= META.SHIFT_ON | META.SHIFT_LEFT_ON;
  if (e.altKey) m |= META.ALT_ON | META.ALT_LEFT_ON;
  if (e.ctrlKey) m |= META.CTRL_ON | META.CTRL_LEFT_ON;
  if (e.metaKey) m |= META.META_ON | META.META_LEFT_ON;
  if (e.getModifierState?.('CapsLock')) m |= META.CAPS_LOCK_ON;
  return m;
}
