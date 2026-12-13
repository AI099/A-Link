// Thin wrapper around Google's adb tool: finding it, listing devices, wireless pairing.
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const EXE = process.platform === 'win32' ? 'adb.exe' : 'adb';
const PLATFORM_TOOLS_URL = {
  win32: 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip',
  darwin: 'https://dl.google.com/android/repository/platform-tools-latest-darwin.zip',
  linux: 'https://dl.google.com/android/repository/platform-tools-latest-linux.zip',
}[process.platform];

let adbPath = null;

/** Look for adb in the app's own copy, the Android SDK, and PATH. */
export function findAdb(appDataDir) {
  const candidates = [
    join(appDataDir, 'platform-tools', EXE),
    process.env.ANDROID_HOME && join(process.env.ANDROID_HOME, 'platform-tools', EXE),
    process.env.ANDROID_SDK_ROOT && join(process.env.ANDROID_SDK_ROOT, 'platform-tools', EXE),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', EXE),
    process.env.HOME && join(process.env.HOME, 'Library', 'Android', 'sdk', 'platform-tools', EXE),
    process.env.HOME && join(process.env.HOME, 'Android', 'Sdk', 'platform-tools', EXE),
    ...(process.env.PATH || '').split(delimiter).map((dir) => dir && join(dir, EXE)),
  ].filter(Boolean);
  adbPath = candidates.find((p) => existsSync(p)) || null;
  return adbPath;
}

/** Download Google's platform-tools (which contains adb) into the app's data folder. */
export async function downloadAdb(appDataDir) {
  if (!PLATFORM_TOOLS_URL) throw new Error(`Unsupported platform: ${process.platform}`);
  const { writeFile, rm } = await import('node:fs/promises');
  const res = await fetch(PLATFORM_TOOLS_URL);
  if (!res.ok) throw new Error(`Could not download adb (HTTP ${res.status})`);
  mkdirSync(appDataDir, { recursive: true });
  const zip = join(appDataDir, 'platform-tools.zip');
  await writeFile(zip, Buffer.from(await res.arrayBuffer()));
  await unzip(zip, appDataDir);
  await rm(zip, { force: true });
  return findAdb(appDataDir);
}

// Windows 10+ and macOS ship a bsdtar that reads zip files; Linux uses unzip.
function unzip(zip, dir) {
  const [cmd, args] = process.platform === 'linux' ? ['unzip', ['-o', '-q', zip, '-d', dir]] : ['tar', ['-xf', zip, '-C', dir]];
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true }, (err, _out, stderr) => (err ? reject(new Error(`Could not unpack adb: ${stderr || err.message}`)) : resolve()));
  });
}

export function getAdbPath() {
  return adbPath;
}

/** Run adb and resolve with stdout. `serial` targets one device. */
export function adb(args, { serial, timeout = 15000 } = {}) {
  if (!adbPath) return Promise.reject(new Error('adb not found'));
  const full = serial ? ['-s', serial, ...args] : args;
  return new Promise((resolve, reject) => {
    execFile(adbPath, full, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || stdout || err.message).toString().trim();
        reject(new Error(msg || `adb ${full.join(' ')} failed`));
      } else {
        resolve(stdout.toString());
      }
    });
  });
}

/** Start a long-running adb process (used for the on-phone server). */
export function adbSpawn(args, { serial } = {}) {
  const full = serial ? ['-s', serial, ...args] : args;
  return spawn(adbPath, full, { windowsHide: true });
}

/**
 * Parse `adb devices -l`.
 * @returns {{serial:string,state:string,model?:string,product?:string,wireless:boolean}[]}
 */
export function parseDevices(output) {
  return output
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith('*'))
    .map((line) => {
      const [serial, state, ...rest] = line.split(/\s+/);
      const info = Object.fromEntries(
        rest.filter((kv) => kv.includes(':')).map((kv) => {
          const i = kv.indexOf(':');
          return [kv.slice(0, i), kv.slice(i + 1)];
        }),
      );
      const wireless = /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(serial) || serial.includes('._adb-tls-connect.');
      return { serial, state, model: info.model?.replace(/_/g, ' '), product: info.product, wireless };
    });
}

// adb can hold the same phone twice over Wi-Fi: once by IP:port (from "adb connect") and once
// by its network name (adb's own auto-connect). Both name the same hardware serial number.
const hardwareSerials = new Map(); // adb serial -> ro.serialno

async function hardwareSerial(d) {
  const fromName = /^adb-([^-]+)-/.exec(d.serial)?.[1];
  if (fromName) return fromName;
  if (!hardwareSerials.has(d.serial)) {
    const sn = (await adb(['shell', 'getprop', 'ro.serialno'], { serial: d.serial, timeout: 5000 }).catch(() => '')).trim();
    if (!sn) return d.serial; // don't cache failures
    hardwareSerials.set(d.serial, sn);
  }
  return hardwareSerials.get(d.serial);
}

/** Keep one entry per physical phone, preferring `preferred` serials (e.g. ones already mirroring). */
export function dedupeDevices(devices, preferred = new Set()) {
  const byHw = new Map();
  for (const d of devices) {
    const prev = byHw.get(d.hw);
    const better = !prev
      || (preferred.has(d.serial) && !preferred.has(prev.serial))
      || (prev.state !== 'device' && d.state === 'device')
      || (prev.wireless && !d.wireless); // USB beats Wi-Fi when both are plugged in
    if (better) byHw.set(d.hw, d);
  }
  return devices.filter((d) => byHw.get(d.hw) === d);
}

export async function listDevices(preferred) {
  const devices = parseDevices(await adb(['devices', '-l']));
  await Promise.all(devices.map(async (d) => {
    d.hw = d.state === 'device' ? await hardwareSerial(d) : d.serial;
  }));
  return dedupeDevices(devices, preferred);
}

/**
 * Parse `adb mdns services`: phones advertising Wireless debugging on the local network.
 * @returns {{name:string,type:'pairing'|'connect'|'other',address:string}[]}
 */
export function parseMdns(output) {
  return output
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 3)
    .map(([name, service, address]) => ({
      name,
      type: service.startsWith('_adb-tls-pairing') ? 'pairing' : service.startsWith('_adb-tls-connect') ? 'connect' : 'other',
      address,
    }));
}

export async function mdnsServices() {
  return parseMdns(await adb(['mdns', 'services']));
}

/**
 * Is something on the phone's screen hidden from capture right now? Apps can mark windows
 * "secure" (banking, passwords) and streaming apps play DRM-protected video; Android shows
 * both as black in any screen recording. Read-only: asks the display compositor.
 */
export async function protectedContentShown(serial) {
  const out = await adb(['shell', 'dumpsys SurfaceFlinger 2>/dev/null | grep -cE "hasProtectedContent=true|isSecure=true"'], { serial, timeout: 5000 })
    .catch((err) => err.message); // grep -c exits 1 when the count is 0
  return Number.parseInt(String(out).trim(), 10) > 0;
}

export async function pair(address, code) {
  const out = await adb(['pair', address, code], { timeout: 30000 });
  if (!/Successfully paired/i.test(out)) throw new Error(out.trim() || 'Pairing failed');
  return out.trim();
}

export async function connect(address) {
  const out = await adb(['connect', address], { timeout: 20000 });
  if (/cannot|failed|unable/i.test(out)) throw new Error(out.trim());
  return out.trim();
}

export async function disconnect(address) {
  return (await adb(['disconnect', address])).trim();
}
