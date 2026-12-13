// One mirroring session with one device: starts the scrcpy server on the phone,
// receives the video stream, and sends input back.
import { EventEmitter } from 'node:events';
import { randomInt } from 'node:crypto';
import { createServer } from 'node:net';

import { adb, adbSpawn } from './adb.js';
import { SERVER_VERSION } from './server-version.js';
import { DeviceMessageParser, VideoStreamParser } from './stream.js';

const DEVICE_SERVER_PATH = '/data/local/tmp/a-link-server.jar';
const CONNECT_TIMEOUT_MS = 15000;

export const DEFAULT_OPTIONS = {
  maxSize: 1600, // longest side in pixels; lower = less Wi-Fi bandwidth and latency
  bitRate: 8_000_000,
  maxFps: 60,
};

/**
 * Events: 'name' (string), 'codec' (string), 'session' ({width,height}), 'packet' ({config,keyFrame,pts,data}),
 *         'clipboard' (string), 'closed' (Error|null)
 */
export class DeviceSession extends EventEmitter {
  constructor(serial, serverFile, options = {}) {
    super();
    this.serial = serial;
    this.serverFile = serverFile;
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.scid = randomInt(0, 0x7fffffff).toString(16).padStart(8, '0');
    this.socketName = `scrcpy_${this.scid}`;
    this.closed = false;
    this.serverLog = '';
  }

  async start() {
    const { serial } = this;
    await adb(['push', this.serverFile, DEVICE_SERVER_PATH], { serial, timeout: 30000 });

    // The computer listens; the phone connects back through an adb "reverse" tunnel.
    this.listener = createServer();
    await new Promise((resolve, reject) => {
      this.listener.once('error', reject);
      this.listener.listen(0, '127.0.0.1', resolve);
    });
    const port = this.listener.address().port;
    await adb(['reverse', `localabstract:${this.socketName}`, `tcp:${port}`], { serial });

    const sockets = this.#acceptSockets(2); // video, then control

    const o = this.options;
    const args = [
      'shell',
      `CLASSPATH=${DEVICE_SERVER_PATH}`,
      'app_process', '/', 'com.genymobile.scrcpy.Server', SERVER_VERSION,
      `scid=${this.scid}`,
      'log_level=info',
      'audio=false',
      'video_codec=h264',
      `max_size=${o.maxSize}`,
      `video_bit_rate=${o.bitRate}`,
      `max_fps=${o.maxFps}`,
      'clipboard_autosync=true',
    ];
    this.proc = adbSpawn(args, { serial });
    const log = (d) => {
      this.serverLog = (this.serverLog + d.toString()).slice(-8000);
    };
    this.proc.stdout.on('data', log);
    this.proc.stderr.on('data', log);
    this.proc.on('exit', (code) => {
      if (!this.closed) this.close(new Error(`The phone-side server stopped (code ${code}).\n${this.serverLog.trim()}`));
    });

    let video, control;
    try {
      [video, control] = await sockets;
    } catch (err) {
      this.close(err);
      throw err;
    } finally {
      adb(['reverse', '--remove', `localabstract:${this.socketName}`], { serial }).catch(() => {});
      this.listener.close();
    }
    this.video = video;
    this.control = control;
    for (const s of [video, control]) s.setNoDelay(true);

    const videoParser = new VideoStreamParser({
      onDeviceName: (name) => this.emit('name', name),
      onCodec: (codec) => this.emit('codec', codec),
      onSession: (s) => this.emit('session', s),
      onPacket: (p) => this.emit('packet', p),
      onError: (err) => this.close(err),
    });
    const deviceParser = new DeviceMessageParser({
      onClipboard: (text) => this.emit('clipboard', text),
      onError: (err) => this.close(err),
    });
    video.on('data', (d) => videoParser.push(d));
    control.on('data', (d) => deviceParser.push(d));
    for (const s of [video, control]) {
      s.on('error', (err) => this.close(err));
      s.on('close', () => this.close(null));
    }
  }

  #acceptSockets(count) {
    return new Promise((resolve, reject) => {
      const got = [];
      this.rejectAccept = (err) => {
        clearTimeout(timer);
        got.forEach((s) => s.destroy());
        reject(err);
      };
      const timer = setTimeout(() => {
        got.forEach((s) => s.destroy());
        reject(new Error(`The phone did not connect back within ${CONNECT_TIMEOUT_MS / 1000}s.\n${this.serverLog.trim()}`));
      }, CONNECT_TIMEOUT_MS);
      this.listener.on('connection', (socket) => {
        got.push(socket);
        if (got.length === count) {
          clearTimeout(timer);
          resolve(got);
        }
      });
    });
  }

  /** Send one serialized control message (built in the device window). */
  send(buf) {
    if (!this.closed && this.control?.writable) this.control.write(buf);
  }

  close(err = null) {
    if (this.closed) return;
    this.closed = true;
    this.rejectAccept?.(err || new Error('Session closed'));
    this.video?.destroy();
    this.control?.destroy();
    this.listener?.close();
    this.proc?.kill();
    this.emit('closed', err);
  }
}
