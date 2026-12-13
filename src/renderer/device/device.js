import * as ctl from './control.js';
import { AudioPlayer } from './audio.js';
import { VideoPlayer } from './decoder.js';
import { KEYCODE, androidKeycode, metaState } from './keymap.js';

const { alink } = window;
const stage = document.getElementById('stage');
const canvas = document.getElementById('screen');
const overlay = document.getElementById('overlay');
const overlayText = document.getElementById('overlay-text');
const reconnectBtn = document.getElementById('reconnect');

let video = { width: 0, height: 0 }; // current stream size, needed in every touch/scroll message
let clipboardSeq = 1n;
let lastSyncedClipboard = null;
let ended = false;

const send = (bytes) => {
  if (!ended) alink.sendControl(bytes);
};

// ---------- status overlay ----------

function showStatus(text, { error = false } = {}) {
  overlay.hidden = false;
  overlay.classList.toggle('error', error);
  overlayText.textContent = text;
  reconnectBtn.hidden = !error;
}

reconnectBtn.addEventListener('click', () => {
  showStatus('Reconnecting…');
  alink.reconnect();
});

// ---------- video ----------

const player = new VideoPlayer(canvas, {
  onFirstFrame: () => {
    overlay.hidden = true;
    fitCanvas();
    canvas.focus();
  },
  onError: (err) => {
    console.warn('Decoder error, requesting a fresh key frame:', err);
    send(ctl.simple(ctl.MSG.RESET_VIDEO));
  },
  onBacklog: () => send(ctl.simple(ctl.MSG.RESET_VIDEO)),
});

function fitCanvas() {
  if (!video.width) return;
  const scale = Math.min(stage.clientWidth / video.width, stage.clientHeight / video.height);
  canvas.style.width = `${Math.floor(video.width * scale)}px`;
  canvas.style.height = `${Math.floor(video.height * scale)}px`;
}
new ResizeObserver(fitCanvas).observe(stage);

alink.onName((name) => {
  document.title = `${name} — A-Link`;
});
alink.onCodec((codec) => {
  if (codec !== 'h264') showStatus(`Unsupported video codec: ${codec}`, { error: true });
});
alink.onSession(({ width, height }) => {
  video = { width, height };
  fitCanvas();
});
alink.onPacket((p) => player.push(p));
const audio = new AudioPlayer();
const muteBtn = document.querySelector('button[data-action="mute"]');
alink.onAudioCodec((codec) => {
  if (codec !== 'opus') console.warn('Unexpected audio codec', codec);
});
alink.onAudio((p) => {
  if (!ended) audio.push(p);
});
alink.onAudioDisabled((reason) => {
  muteBtn.disabled = true;
  muteBtn.title = `No sound: ${reason}`;
});

alink.onClipboard((text) => {
  lastSyncedClipboard = text; // main process already copied it to the PC clipboard
});
alink.onClosed((message) => {
  ended = true;
  const wasShowing = player.framesShown > 0;
  player.close();
  audio.close();
  const headline = wasShowing ? 'Lost the connection to the phone.' : 'Couldn’t connect to the phone.';
  const hint = wasShowing ? '' : '\n\nCheck that it’s unlocked, on the same Wi-Fi, and Wireless debugging is still on.';
  showStatus(message ? `${headline}\n\n${message}${hint}` : 'The phone disconnected.', { error: true });
});

// ---------- stats (Ctrl+Alt+S) ----------

const statsEl = document.getElementById('stats');
let statsPrev = null;
let packetsIn = 0;
let lastPacketAt = 0;
let worstGapMs = 0;
alink.onPacket(() => {
  const now = performance.now();
  if (lastPacketAt) worstGapMs = Math.max(worstGapMs, now - lastPacketAt);
  lastPacketAt = now;
  packetsIn++;
});

setInterval(() => {
  const s = { ...player.stats, packetsIn, t: performance.now() };
  if (statsPrev && !statsEl.hidden) {
    const secs = (s.t - statsPrev.t) / 1000;
    const rate = (k) => ((s[k] - statsPrev[k]) / secs).toFixed(0);
    statsEl.textContent = [
      `${video.width}×${video.height}`,
      `shown    ${rate('shown')} fps`,
      `received ${rate('packetsIn')} fps`,
      `skipped  ${rate('skipped')}/s`,
      `buffer   ${player.bufferMs.toFixed(0)} ms`,
      `worst gap ${worstGapMs.toFixed(0)} ms`,
    ].join('\n');
  }
  worstGapMs = 0;
  statsPrev = s;
}, 1000);

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.altKey && e.code === 'KeyS') {
    e.stopImmediatePropagation();
    e.preventDefault();
    statsEl.hidden = !statsEl.hidden;
  }
}, { capture: true });

// ---------- "this app blocks screen sharing" notice ----------
// When most of the picture is black, ask the phone whether protected content is on screen,
// so you can tell an app that blocks capture from one that's simply dark.

const protectedNote = document.getElementById('protected');
const sampler = document.createElement('canvas');
sampler.width = 24;
sampler.height = 48;
const samplerCtx = sampler.getContext('2d', { willReadFrequently: true });
let protectedDismissed = false;
let lastProtectedCheck = 0;

function mostlyBlack() {
  if (!player.framesShown) return false;
  samplerCtx.drawImage(canvas, 0, 0, sampler.width, sampler.height);
  const px = samplerCtx.getImageData(0, 0, sampler.width, sampler.height).data;
  let dark = 0;
  for (let i = 0; i < px.length; i += 4) if (Math.max(px[i], px[i + 1], px[i + 2]) < 12) dark++;
  return dark / (px.length / 4) > 0.55;
}

setInterval(async () => {
  if (ended) return;
  if (!mostlyBlack()) {
    protectedNote.hidden = true;
    protectedDismissed = false; // show again next time an app blocks capture
    return;
  }
  if (protectedDismissed || Date.now() - lastProtectedCheck < 3000) return;
  lastProtectedCheck = Date.now();
  protectedNote.hidden = !(await alink.checkProtected());
}, 1000);

document.getElementById('protected-close').addEventListener('click', () => {
  protectedDismissed = true;
  protectedNote.hidden = true;
  canvas.focus();
});

// ---------- mouse → touch ----------

function positionOf(e) {
  const r = canvas.getBoundingClientRect();
  const x = Math.min(Math.max(e.clientX - r.left, 0), r.width - 1);
  const y = Math.min(Math.max(e.clientY - r.top, 0), r.height - 1);
  return {
    x: (x * video.width) / r.width,
    y: (y * video.height) / r.height,
    width: video.width,
    height: video.height,
  };
}

function key(keycode) {
  send(ctl.injectKeycode(ctl.ACTION.DOWN, keycode));
  send(ctl.injectKeycode(ctl.ACTION.UP, keycode));
}

let leftDown = false;
let hoverQueued = null;

canvas.addEventListener('pointerdown', (e) => {
  if (!video.width) return;
  e.preventDefault();
  canvas.focus();
  switch (e.button) {
    case 0:
      leftDown = true;
      canvas.setPointerCapture(e.pointerId);
      send(ctl.injectTouch(ctl.ACTION.DOWN, ctl.POINTER_ID_MOUSE, positionOf(e), 1, ctl.BUTTON.PRIMARY, ctl.BUTTON.PRIMARY));
      break;
    case 1: // middle click: Home
      send(ctl.injectKeycode(ctl.ACTION.DOWN, KEYCODE.HOME));
      break;
    case 2: // right click: Back (also wakes the screen)
      send(ctl.backOrScreenOn(ctl.ACTION.DOWN));
      break;
    case 3: // mouse "back" side button
      send(ctl.injectKeycode(ctl.ACTION.DOWN, KEYCODE.BACK));
      break;
    case 4: // mouse "forward" side button: recent apps
      send(ctl.injectKeycode(ctl.ACTION.DOWN, KEYCODE.APP_SWITCH));
      break;
  }
});

function endPress(e) {
  if (!leftDown) return;
  leftDown = false;
  send(ctl.injectTouch(ctl.ACTION.UP, ctl.POINTER_ID_MOUSE, positionOf(e), 0, ctl.BUTTON.PRIMARY, 0));
}

canvas.addEventListener('pointerup', (e) => {
  if (!video.width) return;
  switch (e.button) {
    case 0: endPress(e); break;
    case 1: send(ctl.injectKeycode(ctl.ACTION.UP, KEYCODE.HOME)); break;
    case 2: send(ctl.backOrScreenOn(ctl.ACTION.UP)); break;
    case 3: send(ctl.injectKeycode(ctl.ACTION.UP, KEYCODE.BACK)); break;
    case 4: send(ctl.injectKeycode(ctl.ACTION.UP, KEYCODE.APP_SWITCH)); break;
  }
});
canvas.addEventListener('pointercancel', endPress);
canvas.addEventListener('lostpointercapture', endPress);

canvas.addEventListener('pointermove', (e) => {
  if (!video.width) return;
  if (leftDown) {
    for (const ev of e.getCoalescedEvents?.() ?? [e]) {
      send(ctl.injectTouch(ctl.ACTION.MOVE, ctl.POINTER_ID_MOUSE, positionOf(ev), 1, 0, ctl.BUTTON.PRIMARY));
    }
  } else {
    // Hover (shows tooltips / hover states in apps); at most one per frame.
    if (!hoverQueued) requestAnimationFrame(() => {
      send(ctl.injectTouch(ctl.ACTION.HOVER_MOVE, ctl.POINTER_ID_MOUSE, positionOf(hoverQueued), 0, 0, 0));
      hoverQueued = null;
    });
    hoverQueued = e;
  }
});

canvas.addEventListener('wheel', (e) => {
  if (!video.width) return;
  e.preventDefault();
  // ~100px per wheel notch in Chromium. Android: positive vscroll = up.
  const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 3 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 0.1 : 100;
  const notches = (d) => Math.max(-16, Math.min(16, d / unit));
  send(ctl.injectScroll(positionOf(e), notches(e.deltaX), -notches(e.deltaY), 0));
}, { passive: false });

canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('auxclick', (e) => e.preventDefault());

// ---------- keyboard ----------

const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock']);
const keysDown = new Map(); // code -> repeat count

async function pastePcClipboard() {
  const text = await alink.readPcClipboard();
  if (!text) return;
  lastSyncedClipboard = text;
  send(ctl.setClipboard(clipboardSeq++, text, true));
}

window.addEventListener('keydown', (e) => {
  if (ended || !video.width || e.isComposing) return;
  // Let toolbar buttons keep normal keyboard activation.
  if (e.target instanceof HTMLButtonElement && (e.key === 'Enter' || e.key === ' ')) return;
  if (MODIFIER_CODES.has(e.code)) return; // carried in metaState of the other keys
  e.preventDefault();

  const altGr = e.getModifierState('AltGraph');
  const ctrl = e.ctrlKey && !altGr;
  const alt = e.altKey && !altGr;

  if (ctrl && !alt && e.code === 'KeyV') {
    pastePcClipboard();
    return;
  }

  // Printable characters go as text: this respects the PC's keyboard layout.
  if (e.key.length === 1 && !ctrl && !alt && !e.metaKey) {
    send(ctl.injectText(e.key));
    return;
  }

  const keycode = androidKeycode(e.code);
  if (keycode === undefined) return;
  const repeat = e.repeat ? (keysDown.get(e.code) ?? 0) + 1 : 0;
  keysDown.set(e.code, repeat);
  send(ctl.injectKeycode(ctl.ACTION.DOWN, keycode, repeat, metaState(e)));
});

window.addEventListener('keyup', (e) => {
  if (!keysDown.has(e.code)) return;
  keysDown.delete(e.code);
  const keycode = androidKeycode(e.code);
  if (keycode !== undefined) send(ctl.injectKeycode(ctl.ACTION.UP, keycode, 0, metaState(e)));
});

// Release anything still held if the window loses focus mid-press.
window.addEventListener('blur', () => {
  for (const code of keysDown.keys()) {
    const keycode = androidKeycode(code);
    if (keycode !== undefined) send(ctl.injectKeycode(ctl.ACTION.UP, keycode));
  }
  keysDown.clear();
});

// PC → phone clipboard: when you come back to this window, give the phone whatever you copied.
window.addEventListener('focus', async () => {
  if (ended || !video.width) return;
  const text = await alink.readPcClipboard();
  if (text && text !== lastSyncedClipboard) {
    lastSyncedClipboard = text;
    send(ctl.setClipboard(clipboardSeq++, text, false));
  }
});

// ---------- toolbar ----------

let screenOff = false;
let pinned = false;

document.getElementById('toolbar').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  switch (btn.dataset.action) {
    case 'back':
      send(ctl.backOrScreenOn(ctl.ACTION.DOWN));
      send(ctl.backOrScreenOn(ctl.ACTION.UP));
      break;
    case 'home': key(KEYCODE.HOME); break;
    case 'recents': key(KEYCODE.APP_SWITCH); break;
    case 'mute': {
      const muted = btn.getAttribute('aria-pressed') !== 'true';
      audio.setMuted(muted);
      btn.setAttribute('aria-pressed', String(muted));
      btn.title = muted ? 'Unmute phone sound' : 'Mute phone sound on this PC';
      break;
    }
    case 'notifications': send(ctl.simple(ctl.MSG.EXPAND_NOTIFICATION_PANEL)); break;
    case 'rotate': send(ctl.simple(ctl.MSG.ROTATE_DEVICE)); break;
    case 'screen-off':
      screenOff = !screenOff;
      send(ctl.setDisplayPower(!screenOff));
      btn.setAttribute('aria-pressed', String(screenOff));
      break;
    case 'pin':
      pinned = await alink.setPinned(!pinned);
      btn.setAttribute('aria-pressed', String(pinned));
      break;
  }
  canvas.focus();
});

showStatus('Connecting to your phone…');
