import { app, BrowserWindow, clipboard, ipcMain, screen, shell } from 'electron';
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

import * as adb from './adb.js';
import { EmulatorManager } from './emulator.js';
import { DeviceSession } from './session.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RENDERER = join(ROOT, 'src', 'renderer');
const PRELOAD = join(ROOT, 'src', 'preload');
const SERVER_FILE = app.isPackaged
  ? join(process.resourcesPath, 'scrcpy-server')
  : join(ROOT, 'vendor', 'scrcpy-server');
const TOOLBAR_HEIGHT = 44; // must match --toolbar-height in device.css

let launcher = null;
/** serial -> { win, session } */
const mirrors = new Map();
/** webContents id -> serial */
const byWebContents = new Map();

const secureWebPrefs = (preload) => ({
  preload: join(PRELOAD, preload),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
});

function createLauncher() {
  launcher = new BrowserWindow({
    width: 900,
    height: 640,
    minWidth: 640,
    minHeight: 480,
    title: 'A-Link',
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    webPreferences: secureWebPrefs('launcher.cjs'),
  });
  launcher.loadFile(join(RENDERER, 'launcher', 'index.html'));
  launcher.on('closed', () => {
    launcher = null;
  });
}

function toLauncher(channel, payload) {
  launcher?.webContents.send(channel, payload);
}

// ---------- adb + device discovery ----------

ipcMain.handle('adb:status', () => ({
  adbPath: adb.findAdb(app.getPath('userData')),
  serverReady: existsSync(SERVER_FILE),
}));

ipcMain.handle('adb:download', async () => adb.downloadAdb(app.getPath('userData')));

ipcMain.handle('devices:list', async () => {
  const [devices, mdns] = await Promise.all([adb.listDevices(new Set(mirrors.keys())), adb.mdnsServices().catch(() => [])]);
  for (const d of devices) d.mirroring = Boolean(mirrors.get(d.serial) && !mirrors.get(d.serial).session.closed);
  return { devices, nearby: mdns.filter((s) => s.type === 'connect') };
});

ipcMain.handle('device:connect', async (_e, address) => adb.connect(address));
ipcMain.handle('device:disconnect', async (_e, address) => adb.disconnect(address));
ipcMain.handle('pair:code', async (_e, { address, code }) => {
  const out = await adb.pair(address, code);
  await autoConnectAfterPair(out);
  return out;
});

// QR pairing: the phone scans a code containing a name and password, then advertises a
// pairing service with that name on the local network. We find it, pair, then connect.
let qrPairing = null;

ipcMain.handle('pair:qr-start', async () => {
  qrPairing?.cancel();
  const name = `a-link-${randomBytes(3).toString('hex')}`;
  const password = String(randomInt(100000, 1000000));
  const qr = await QRCode.toDataURL(`WIFI:T:ADB;S:${name};P:${password};;`, { margin: 1, width: 260 });

  let cancelled = false;
  qrPairing = { cancel: () => (cancelled = true) };
  (async () => {
    const deadline = Date.now() + 120_000;
    while (!cancelled && Date.now() < deadline) {
      const services = await adb.mdnsServices().catch(() => []);
      const svc = services.find((s) => s.type === 'pairing' && s.name === name);
      if (svc) {
        toLauncher('pair:status', { state: 'pairing', message: 'Phone found, pairing…' });
        try {
          const out = await adb.pair(svc.address, password);
          toLauncher('pair:status', { state: 'connecting', message: 'Paired. Connecting…' });
          await autoConnectAfterPair(out);
          toLauncher('pair:status', { state: 'done', message: 'Connected!' });
        } catch (err) {
          toLauncher('pair:status', { state: 'error', message: err.message });
        }
        return;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!cancelled) toLauncher('pair:status', { state: 'error', message: 'Timed out waiting for the phone to scan the code.' });
  })();
  return { qr, name };
});

ipcMain.handle('pair:qr-cancel', () => qrPairing?.cancel());

/** After `adb pair`, wait for the phone's connect service (same guid) and connect to it. */
async function autoConnectAfterPair(pairOutput) {
  const guid = /guid=([^\]\s]+)/.exec(pairOutput)?.[1];
  const started = Date.now();
  const deadline = started + 20_000;
  while (Date.now() < deadline) {
    const devices = await adb.listDevices().catch(() => []);
    if (guid && devices.some((d) => d.serial.startsWith(guid) && d.state === 'device')) return;
    // adb usually connects to a freshly paired phone by itself within a few seconds;
    // connecting ourselves before that would leave the phone listed twice.
    if (Date.now() - started < 6000) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    const services = await adb.mdnsServices().catch(() => []);
    const svc = services.find((s) => s.type === 'connect' && (!guid || s.name === guid));
    if (svc) {
      await adb.connect(svc.address);
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('Paired, but could not find the phone to connect. Use "Connect by address" with the IP & port shown under Wireless debugging.');
}

// ---------- virtual phones (Android Emulator) ----------

const emulators = new EmulatorManager(() => adb.getAdbPath() || adb.findAdb(app.getPath('userData')));
let emulatorBusy = false;

ipcMain.handle('emu:status', () => emulators.status());

ipcMain.handle('emu:create', async () => {
  if (emulatorBusy) throw new Error('Already setting up a virtual phone.');
  emulatorBusy = true;
  try {
    return await emulators.createLatest((p) => toLauncher('emu:progress', p));
  } finally {
    emulatorBusy = false;
  }
});

ipcMain.handle('emu:start', async (_e, { name, ownWindow }) => {
  toLauncher('devices:changed');
  const serial = await emulators.start(name, {
    ownWindow,
    onProgress: (step) => toLauncher('emu:progress', { name, step }),
  });
  toLauncher('emu:progress', { name, step: null });
  // In "own window" mode the emulator shows itself; otherwise show it in an A-Link window.
  if (!ownWindow) openMirror(serial, name.replace(/_/g, ' '));
  toLauncher('devices:changed');
  return serial;
});

ipcMain.handle('emu:stop', async (_e, name) => {
  const serial = (await emulators.runningAvds()).get(name);
  if (serial) mirrors.get(serial)?.win.close();
  await emulators.stop(name);
  toLauncher('devices:changed');
});

// ---------- mirroring windows ----------

ipcMain.handle('mirror:open', (_e, { serial, label }) => {
  const existing = mirrors.get(serial);
  if (existing && existing.session.closed) {
    existing.win.close();
  } else if (existing) {
    existing.win.show();
    existing.win.focus();
    return;
  }
  openMirror(serial, label);
});

function openMirror(serial, label) {
  const work = screen.getPrimaryDisplay().workArea;
  const height = Math.round(work.height * 0.85);
  const width = Math.round((height - TOOLBAR_HEIGHT) * (9 / 19.5));
  const win = new BrowserWindow({
    width,
    height,
    x: work.x + work.width - width - 24,
    y: work.y + Math.round((work.height - height) / 2),
    minWidth: 200,
    minHeight: 300,
    title: label || serial,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    useContentSize: true,
    webPreferences: {
      ...secureWebPrefs('device.cjs'),
      // Keep full speed while you work in other windows: that's the whole point.
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  const wcId = win.webContents.id;
  const session = new DeviceSession(serial, SERVER_FILE);
  mirrors.set(serial, { win, session });
  byWebContents.set(wcId, serial);
  toLauncher('devices:changed');

  const send = (channel, payload) => {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  };
  session.on('name', (name) => {
    if (!win.isDestroyed()) win.setTitle(`${name} — A-Link`);
    send('dev:name', name);
  });
  session.on('codec', (codec) => send('dev:codec', codec));
  session.on('session', (s) => {
    send('dev:session', s);
    fitWindowToScreen(win, s.width, s.height);
  });
  session.on('packet', (p) => send('dev:packet', { config: p.config, keyFrame: p.keyFrame, pts: Number(p.pts), data: p.data }));
  session.on('audio-codec', (codec) => send('dev:audio-codec', codec));
  session.on('audio-packet', (p) => send('dev:audio', { config: p.config, pts: Number(p.pts), data: p.data }));
  session.on('audio-disabled', (reason) => send('dev:audio-disabled', reason));
  session.on('clipboard', (text) => {
    clipboard.writeText(text);
    send('dev:clipboard', text);
  });
  session.on('closed', (err) => {
    let message = err ? err.message : null;
    if (message?.startsWith('The device could not capture its screen') && serial.startsWith('emulator-')) {
      message += ' Stop the virtual phone and start it again from A-Link, which repairs its graphics settings on start. It still works in the emulator’s own window.';
    }
    send('dev:closed', message);
    toLauncher('devices:changed');
  });

  win.on('closed', () => {
    session.close();
    if (mirrors.get(serial)?.win === win) mirrors.delete(serial);
    byWebContents.delete(wcId);
    toLauncher('devices:changed');
  });

  win.loadFile(join(RENDERER, 'device', 'index.html'), { query: { serial } });
  win.webContents.once('did-finish-load', () => {
    session.start().catch((err) => send('dev:closed', err.message));
  });
}

function fitWindowToScreen(win, videoW, videoH) {
  if (win.isDestroyed()) return;
  const ratio = videoW / videoH;
  win.setAspectRatio(ratio, { width: 0, height: TOOLBAR_HEIGHT });
  const work = screen.getDisplayMatching(win.getBounds()).workArea;
  const [, curH] = win.getContentSize();
  let h = Math.min(curH, Math.round(work.height * 0.9)) - TOOLBAR_HEIGHT;
  let w = Math.round(h * ratio);
  if (w > work.width * 0.9) {
    w = Math.round(work.width * 0.9);
    h = Math.round(w / ratio);
  }
  win.setContentSize(w, h + TOOLBAR_HEIGHT);
}

const sessionFor = (e) => mirrors.get(byWebContents.get(e.sender.id))?.session;
const windowFor = (e) => mirrors.get(byWebContents.get(e.sender.id))?.win;

ipcMain.on('dev:control', (e, bytes) => {
  if (bytes instanceof Uint8Array) sessionFor(e)?.send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
});
ipcMain.handle('dev:pc-clipboard', () => clipboard.readText());
ipcMain.handle('dev:check-protected', (e) => {
  const serial = byWebContents.get(e.sender.id);
  return serial ? adb.protectedContentShown(serial) : false;
});
ipcMain.handle('dev:pin', (e, on) => {
  const win = windowFor(e);
  win?.setAlwaysOnTop(Boolean(on), 'floating');
  return win?.isAlwaysOnTop() ?? false;
});
ipcMain.on('dev:reconnect', (e) => {
  const serial = byWebContents.get(e.sender.id);
  const entry = serial && mirrors.get(serial);
  if (!entry) return;
  // A fresh window is simpler than resetting the old one's decoder and state.
  const label = entry.win.getTitle();
  entry.win.close();
  openMirror(serial, label);
});

// ---------- app lifecycle ----------

app.whenReady().then(() => {
  // Open external links in the user's browser, never inside the app.
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://')) shell.openExternal(url);
      return { action: 'deny' };
    });
    contents.on('will-navigate', (ev) => ev.preventDefault());
  });
  createLauncher();
  app.on('activate', () => {
    if (!launcher) createLauncher();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  for (const { session } of mirrors.values()) session.close();
});
