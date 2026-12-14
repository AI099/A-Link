// Virtual phones: drives Google's Android Emulator from the user's Android SDK.
// A-Link installs the emulator and a system image with sdkmanager, creates a virtual device
// with avdmanager and starts it in the emulator's own window (which has the extended controls).
// It can also be shown in an A-Link window through the same adb pipeline as a phone, but as of
// emulator 37.3/37.4 Android 17 images can't capture their own screen (screencap aborts with
// "hasReadColorBufferDma"), so the emulator's window is the default.
//
// The same bug crashes the display service (surfaceflinger) whenever something samples screen
// colours. On a stock image that is the gesture-navigation handle, constantly, so the phone
// boot-loops. With 3-button navigation nothing samples the screen and the image runs fine,
// hardware graphics included. A-Link switches virtual phones to 3-button navigation on their
// first start (booting once with software graphics to get there) and keeps it that way.
import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { adb, listDevices } from './adb.js';

const WIN = process.platform === 'win32';
const ABI = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';

export function findSdk(adbPath) {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    adbPath && dirname(dirname(adbPath)), // <sdk>/platform-tools/adb
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
    join(homedir(), 'Library', 'Android', 'sdk'),
    join(homedir(), 'Android', 'Sdk'),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(join(p, 'cmdline-tools')) || existsSync(join(p, 'emulator'))) || null;
}

/** sdkmanager/avdmanager are Java programs: find a JDK (17+) to run them with. */
export function findJava() {
  const exe = WIN ? 'java.exe' : 'java';
  const roots = [];
  if (process.env.JAVA_HOME) roots.push(process.env.JAVA_HOME);
  const studio = WIN
    ? [join(process.env.ProgramFiles || 'C:\\Program Files', 'Android', 'Android Studio', 'jbr')]
    : ['/Applications/Android Studio.app/Contents/jbr/Contents/Home', join(homedir(), 'android-studio', 'jbr')];
  roots.push(...studio);
  const scanDirs = WIN
    ? [
        process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft'),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft'),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'Java'),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'Eclipse Adoptium'),
      ]
    : ['/usr/lib/jvm', '/Library/Java/JavaVirtualMachines'];
  for (const dir of scanDirs.filter(Boolean)) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((n) => /jdk|jre|openjdk/i.test(n)).sort().reverse()) {
      roots.push(join(dir, name), join(dir, name, 'Contents', 'Home'));
    }
  }
  return roots.find((r) => existsSync(join(r, 'bin', exe))) || null;
}

function tools(sdk) {
  const bat = WIN ? '.bat' : '';
  return {
    sdkmanager: join(sdk, 'cmdline-tools', 'latest', 'bin', `sdkmanager${bat}`),
    avdmanager: join(sdk, 'cmdline-tools', 'latest', 'bin', `avdmanager${bat}`),
    emulator: join(sdk, 'emulator', WIN ? 'emulator.exe' : 'emulator'),
  };
}

// Windows can only run .bat files through cmd.exe. Build its command line ourselves, quoting the
// path (it often contains a space, e.g. "C:\Users\First Last") and every argument (package names
// contain ";"). Arguments passed here are fixed strings, never user text.
function command(cmd, args) {
  if (!(WIN && cmd.endsWith('.bat'))) return { file: cmd, args, opts: {} };
  const line = [cmd, ...args].map((a) => `"${a}"`).join(' ');
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], opts: { windowsVerbatimArguments: true } };
}

function run(cmd, args, { env, input, timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const c = command(cmd, args);
    const child = execFile(c.file, c.args, { ...c.opts, env, timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).toString().trim().split('\n').slice(-5).join('\n')));
      else resolve(stdout.toString());
    });
    if (input != null) child.stdin.end(input);
  });
}

const javaEnv = (java) => ({ ...process.env, JAVA_HOME: java });

/**
 * Pick the system image to install: the newest stable Android version with Google Play,
 * preferring the standard memory page size (some apps still crash on 16 KB pages).
 * @param {string} listOutput `sdkmanager --list` output
 */
export function pickSystemImage(listOutput, abi = ABI) {
  const re = new RegExp(`system-images;android-(\\d+)(?:\\.(\\d+))?;(google_apis_playstore(?:_ps16k)?);${abi.replace('-', '\\-')}\\b`, 'g');
  const found = new Map();
  for (const m of listOutput.matchAll(re)) {
    const [pkg, major, minor = '0', tag] = m;
    found.set(pkg, { pkg, api: Number(major), minor: Number(minor), ps16k: tag.endsWith('_ps16k') });
  }
  const all = [...found.values()];
  if (!all.length) return null;
  const newestApi = Math.max(...all.map((x) => x.api));
  const latest = all.filter((x) => x.api === newestApi);
  latest.sort((a, b) => (a.ps16k - b.ps16k) || (b.minor - a.minor));
  return latest[0];
}

/** Android version name for an API level, for display. */
export function androidVersion(api) {
  // API 36 = Android 16, API 37 = Android 17, ...
  return api >= 36 ? String(api - 20) : { 35: '15', 34: '14', 33: '13', 32: '12L', 31: '12', 30: '11' }[api] || `API ${api}`;
}

export class EmulatorManager {
  constructor(getAdbPath) {
    this.getAdbPath = getAdbPath;
    this.starting = new Map(); // avd name -> serial
    this.canCapture = new Map(); // serial -> can the virtual phone capture its own screen?
  }

  /** One screenshot tells whether this virtual phone can be shown in an A-Link window. */
  async #probeCapture(serial) {
    if (!this.canCapture.has(serial)) {
      const out = await adb(['exec-out', 'screencap', '-p'], { serial, timeout: 10000 }).catch(() => '');
      this.canCapture.set(serial, out.slice(1, 4) === 'PNG');
    }
    return this.canCapture.get(serial);
  }

  #env() {
    const sdk = findSdk(this.getAdbPath());
    const java = findJava();
    return { sdk, java, t: sdk && tools(sdk) };
  }

  async status() {
    const { sdk, java, t } = this.#env();
    if (!sdk) return { available: false, reason: 'The Android SDK was not found. Install Android Studio (free) to get it, then restart A-Link.' };
    if (!existsSync(t.sdkmanager)) return { available: false, reason: 'The Android SDK command-line tools are missing. In Android Studio: Settings → Languages & Frameworks → Android SDK → SDK Tools → Android SDK Command-line Tools.' };
    if (!java) return { available: false, reason: 'Java was not found. Installing Android Studio includes it.' };

    const emulatorInstalled = existsSync(t.emulator);
    const avds = emulatorInstalled ? await this.listAvds() : [];
    return { available: true, emulatorInstalled, avds };
  }

  async listAvds() {
    const { t } = this.#env();
    const names = (await run(t.emulator, ['-list-avds']).catch(() => ''))
      .split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('INFO'));
    const running = await this.runningAvds();
    const ready = [...running.entries()].filter(([name]) => !this.starting.has(name));
    await Promise.all(ready.map(([, serial]) => this.#probeCapture(serial)));
    return names.map((name) => {
      const avdDir = join(homedir(), '.android', 'avd', `${name}.avd`);
      const cfg = readConfig(join(avdDir, 'config.ini'));
      const api = Number(/android-(\d+)/.exec(cfg['image.sysdir.1'] || '')?.[1]) || null;
      const serial = running.get(name) || null;
      return {
        name,
        displayName: (cfg['avd.ini.displayname'] || name).replace(/_/g, ' '),
        android: api ? androidVersion(api) : null,
        serial,
        canShowInALink: serial ? this.canCapture.get(serial) === true : false,
        state: serial ? (this.starting.has(name) ? 'starting' : 'running') : this.starting.has(name) ? 'starting' : 'stopped',
      };
    });
  }

  /** Map of AVD name -> adb serial for emulators that are currently running. */
  async runningAvds() {
    const out = new Map();
    const devices = await listDevices().catch(() => []);
    await Promise.all(devices.filter((d) => d.serial.startsWith('emulator-')).map(async (d) => {
      const name = (await adb(['emu', 'avd', 'name'], { serial: d.serial, timeout: 5000 }).catch(() => '')).split(/\r?\n/)[0].trim();
      if (name) out.set(name, d.serial);
    }));
    for (const [name, serial] of this.starting) if (!out.has(name)) out.set(name, serial);
    return out;
  }

  /**
   * Install the emulator + newest Android image and create a virtual phone.
   * @param {(p:{step:string, percent?:number})=>void} onProgress
   */
  async createLatest(onProgress) {
    const { java, t } = this.#env();
    const env = javaEnv(java);

    onProgress({ step: 'Finding the newest Android version…' });
    const list = await run(t.sdkmanager, ['--list'], { env, timeout: 180000 });
    const image = pickSystemImage(list);
    if (!image) throw new Error('No Android system image with Google Play was found for this computer.');
    const version = androidVersion(image.api);

    const packages = ['emulator', 'platform-tools', image.pkg];
    await this.#sdkInstall(packages, env, t, (percent, label) => onProgress({ step: `Downloading Android ${version} (${label})…`, percent }));

    onProgress({ step: 'Creating the virtual phone…' });
    const devices = await run(t.avdmanager, ['list', 'device', '-c'], { env });
    const profile = pickDeviceProfile(devices);
    const name = `A-Link_Android_${version}`;
    await run(t.avdmanager, ['create', 'avd', '-n', name, '-k', image.pkg, '-d', profile, '--force'], { env, input: 'no\n', timeout: 120000 });
    repairAvdTarget(name);

    const cfgPath = join(homedir(), '.android', 'avd', `${name}.avd`, 'config.ini');
    writeConfig(cfgPath, {
      'avd.ini.displayname': 'Virtual phone',
      'PlayStore.enabled': image.pkg.includes('playstore') ? 'yes' : 'no',
      'hw.keyboard': 'yes', // type with the PC keyboard
      'hw.ramSize': '6144',
      'disk.dataPartition.size': '16G',
      'hw.cpu.ncore': '4',
      'hw.gpu.enabled': 'yes',
      'hw.gpu.mode': 'auto',
      'showDeviceFrame': 'no',
      'fastboot.forceColdBoot': 'no', // quick boot: resume from where you left off
    });
    onProgress({ step: 'Done', percent: 100 });
    return { name, version };
  }

  #sdkInstall(packages, env, t, onPercent) {
    return new Promise((resolve, reject) => {
      const c = command(t.sdkmanager, ['--install', ...packages]);
      const child = spawn(c.file, c.args, { ...c.opts, env, windowsHide: true });
      let tail = '';
      const onData = (d) => {
        const text = d.toString();
        tail = (tail + text).slice(-4000);
        // Lines look like: [=====      ] 35% Downloading x86_64-37_r08.zip...
        const m = /(\d{1,3})% (?:Downloading|Unzipping) ([^\r\n.]+)/.exec(text.split('\r').pop() || text);
        if (m) onPercent(Number(m[1]), m[2].trim());
        // Every license should already be accepted; if one isn't, stop instead of answering for the user.
        if (/Accept\? \(y\/N\)/.test(text)) {
          child.kill();
          reject(new Error('Google asks you to accept an Android SDK license first. Open Android Studio → SDK Manager once to accept it, then try again.'));
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`sdkmanager failed (code ${code}).\n${tail.trim().split('\n').slice(-4).join('\n')}`))));
    });
  }

  /**
   * Start a virtual phone. Resolves with its adb serial once Android has finished booting.
   * @param {string} name AVD name
   * @param {{ownWindow?:boolean, onProgress?:(step:string)=>void}} opts
   */
  async start(name, { ownWindow = true, onProgress = () => {} } = {}) {
    const running = await this.runningAvds();
    if (running.has(name)) return running.get(name);

    const cfgPath = join(homedir(), '.android', 'avd', `${name}.avd`, 'config.ini');
    // A phone made before this repair resumes a snapshot taken with the wrong graphics setup: cold boot it.
    if (repairAvdTarget(name)) writeConfig(cfgPath, { [COLD_BOOT_KEY]: 'yes' });
    const cfg = readConfig(cfgPath);
    const gpu = cfg['hw.gpu.mode'] || 'auto';

    if (cfg[NAV_FIX_KEY] !== 'yes') {
      // First start: boot safely with software graphics, switch to 3-button navigation, then
      // restart with full graphics. Happens once per virtual phone.
      onProgress('First start: setting up (about a minute, only this once)…');
      const first = await this.#boot(name, SOFTWARE_GPU, false, onProgress);
      await useThreeButtonNavigation(first);
      writeConfig(cfgPath, { [NAV_FIX_KEY]: 'yes', [COLD_BOOT_KEY]: 'yes', 'hw.gpu.mode': gpu === SOFTWARE_GPU ? 'auto' : gpu });
      await adb(['emu', 'kill'], { serial: first, timeout: 20000 }).catch(() => {});
      await waitUntilGone(first);
      return this.start(name, { ownWindow, onProgress });
    }

    // A cold boot after setup, so the phone starts fresh with its full virtual hardware rather than
    // resuming a snapshot saved with different hardware (e.g. before A-Link added the touchscreen).
    const coldBoot = cfg[COLD_BOOT_KEY] === 'yes';
    if (coldBoot) writeConfig(cfgPath, { [COLD_BOOT_KEY]: 'no' });
    const serial = await this.#boot(name, gpu, ownWindow, onProgress, coldBoot).catch(async (err) => {
      if (!(err instanceof GraphicsCrashLoop) || gpu === SOFTWARE_GPU) throw err;
      // Still crash-looping with hardware graphics (e.g. a future image samples the screen
      // elsewhere): fall back to software graphics and remember that.
      onProgress('Switching to software graphics (works around a bug in Google’s Android 17 emulator images)…');
      writeConfig(cfgPath, { 'hw.gpu.mode': SOFTWARE_GPU });
      return this.#boot(name, SOFTWARE_GPU, ownWindow, onProgress, true);
    });
    // If someone switched back to gesture navigation in Settings, the crash would return.
    await useThreeButtonNavigation(serial);
    return serial;
  }

  async #boot(name, gpu, ownWindow, onProgress, coldBoot = false) {
    const { t } = this.#env();
    const port = await freeEmulatorPort();
    const serial = `emulator-${port}`;
    this.starting.set(name, serial);
    try {
      // '-screen multi-touch' is documented as the default, but emulator 37.3 doesn't apply it: without
      // it the phone gets no touchscreen at all, so mouse clicks and swipes in its window do nothing.
      const args = ['-avd', name, '-port', String(port), '-gpu', gpu, '-screen', 'multi-touch'];
      // Hidden boots are only for setup: don't let them replace the snapshot normal starts resume from.
      if (!ownWindow) args.push('-no-window', '-no-snapshot-save');
      if (coldBoot) args.push('-no-snapshot-load');
      // The emulator outlives A-Link's pipes, so give it a log file rather than stdout pipes.
      const logPath = join(tmpdir(), `a-link-emulator-${name}.log`);
      const logFd = openSync(logPath, 'w');
      const proc = spawn(t.emulator, args, { windowsHide: !ownWindow, detached: true, stdio: ['ignore', logFd, logFd] });
      closeSync(logFd);
      const log = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-6000) : '');
      let exited = null;
      proc.on('exit', (code) => (exited = code));
      proc.unref();

      onProgress('Starting the virtual phone…');
      const deadline = Date.now() + 300_000;
      let lastCrashCheck = Date.now();
      for (;;) {
        if (exited !== null) throw new Error(`The emulator stopped while starting (code ${exited}).\n${emulatorHint(log())}`);
        if (Date.now() > deadline) throw new Error(`The virtual phone took too long to start.\n${emulatorHint(log())}`);
        const booted = (await adb(['shell', 'getprop', 'sys.boot_completed'], { serial, timeout: 5000 }).catch(() => '')).trim();
        if (booted === '1') break;
        if (Date.now() - lastCrashCheck > 10_000) {
          lastCrashCheck = Date.now();
          if ((await displayCrashes(serial)) >= 2) {
            await adb(['emu', 'kill'], { serial, timeout: 15000 }).catch(() => {});
            await waitUntilGone(serial);
            throw new GraphicsCrashLoop();
          }
        }
        onProgress('Android is booting…');
        await new Promise((r) => setTimeout(r, 1500));
      }
      return serial;
    } finally {
      this.starting.delete(name);
    }
  }

  async stop(name) {
    const serial = (await this.runningAvds()).get(name);
    if (serial) {
      this.canCapture.delete(serial);
      await adb(['emu', 'kill'], { serial, timeout: 15000 });
    }
  }
}

const SOFTWARE_GPU = 'swiftshader_indirect';
const NAV_FIX_KEY = 'alink.threeButtonNav';
const COLD_BOOT_KEY = 'alink.coldBootNext';

/** Switch the virtual phone to 3-button navigation (no gesture handle sampling the screen). */
async function useThreeButtonNavigation(serial) {
  await adb(['shell', 'cmd', 'overlay', 'enable-exclusive', '--category', 'com.android.internal.systemui.navbar.threebutton'], { serial, timeout: 15000 })
    .catch(() => {});
}

class GraphicsCrashLoop extends Error {
  constructor() {
    super('The virtual phone’s display service keeps crashing with hardware graphics.');
  }
}

/**
 * How many times the display service (surfaceflinger) has crashed on the known graphics bug.
 * Other processes can hit the same assertion harmlessly (e.g. a `screencap`), so only count
 * crash reports whose command line is surfaceflinger.
 */
export function countDisplayCrashes(crashLog) {
  return (crashLog.match(/Cmdline: \/system\/bin\/surfaceflinger[\s\S]*?Abort message: '[^']*hasReadColorBufferDma/g) || []).length;
}

async function displayCrashes(serial) {
  return countDisplayCrashes(await adb(['logcat', '-d', '-b', 'crash'], { serial, timeout: 8000 }).catch(() => ''));
}

async function waitUntilGone(serial) {
  for (let i = 0; i < 20; i++) {
    if (!(await listDevices().catch(() => [])).some((d) => d.serial === serial)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function freeEmulatorPort() {
  const used = new Set((await listDevices().catch(() => [])).map((d) => d.serial));
  for (let p = 5554; p < 5682; p += 2) if (!used.has(`emulator-${p}`)) return p;
  throw new Error('No free emulator port');
}

/** Prefer the newest Pixel phone profile (e.g. pixel_9 over pixel_8; phones over tablets/foldables). */
export function pickDeviceProfile(listOutput) {
  const ids = listOutput.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const pixels = ids
    .map((id) => ({ id, m: /^pixel_(\d+)(a)?$/.exec(id) }))
    .filter((x) => x.m)
    .sort((a, b) => Number(b.m[1]) - Number(a.m[1]) || (a.m[2] ? 1 : 0) - (b.m[2] ? 1 : 0));
  return pixels[0]?.id || ids.find((id) => id.startsWith('pixel')) || 'pixel';
}

/**
 * avdmanager can't parse image names with a minor version ("android-37.0", "android-36.1") and writes
 * `target=android-0` into the AVD's .ini. The emulator then sets up the graphics driver for the
 * wrong Android version: every screen readback (screenshots, the Recents thumbnails Android saves
 * whenever you leave an app) aborts on `hasReadColorBufferDma` and restarts Android. With the real
 * API level, readback works. Returns the corrected .ini text, or null if nothing needs changing.
 */
export function fixAvdTarget(iniText, api) {
  if (!api) return null;
  const want = `target=android-${api}`;
  const m = /^target=.*$/m.exec(iniText);
  if (m && m[0].trim() === want) return null;
  return m ? iniText.replace(/^target=.*$/m, want) : `${iniText.replace(/\s*$/, '')}\n${want}\n`;
}

/** Repair an AVD's target if needed. Returns true if it was changed. */
function repairAvdTarget(name) {
  const avd = join(homedir(), '.android', 'avd');
  const iniPath = join(avd, `${name}.ini`);
  if (!existsSync(iniPath)) return false;
  const cfg = readConfig(join(avd, `${name}.avd`, 'config.ini'));
  const api = Number(/android-(\d+)/.exec(cfg['image.sysdir.1'] || '')?.[1]) || null;
  const fixed = fixAvdTarget(readFileSync(iniPath, 'utf8'), api);
  if (fixed === null) return false;
  writeFileSync(iniPath, fixed);
  return true;
}

function readConfig(path) {
  if (!existsSync(path)) return {};
  return Object.fromEntries(readFileSync(path, 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  }));
}

function writeConfig(path, changes) {
  const cfg = { ...readConfig(path), ...changes };
  // avdmanager writes the emulator's hardware defaults, including this placeholder, which means
  // "keep the phone's storage in a temporary file" (so apps and sign-ins would vanish on restart).
  // Without the line, the emulator keeps it in the virtual phone's own folder.
  if (cfg['disk.dataPartition.path'] === '<temp>') delete cfg['disk.dataPartition.path'];
  writeFileSync(path, Object.entries(cfg).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
}

/** Turn common emulator start failures into advice. */
function emulatorHint(log) {
  if (/(WHPX|Hypervisor Platform)[^\n]*(not (installed|enabled|available|usable|operational)|unavailable|disabled|failed)/i.test(log)) {
    return 'Windows Hypervisor Platform appears to be off. Turn it on in "Turn Windows features on or off", restart the PC, and try again.';
  }
  if (/x86_64 emulation currently requires hardware acceleration/i.test(log)) {
    return 'Hardware acceleration is unavailable. Turn on "Windows Hypervisor Platform" in "Turn Windows features on or off" and restart.';
  }
  return log.trim().split('\n').slice(-6).join('\n');
}
