// One mirroring session with one device: starts the scrcpy server on the phone,
// receives the video and audio streams, and sends input back.
import { EventEmitter } from 'node:events';
import { randomInt } from 'node:crypto';
import { connect as tcpConnect } from 'node:net';

import { adb, adbSpawn } from './adb.js';
import { SERVER_VERSION } from './server-version.js';
import { AudioStreamParser, DeviceMessageParser, VideoStreamParser } from './stream.js';

const DEVICE_SERVER_PATH = '/data/local/tmp/a-link-server.jar';
const CONNECT_TIMEOUT_MS = 15000;

export const DEFAULT_OPTIONS = {
  maxSize: 1600, // longest side in pixels; lower = less Wi-Fi bandwidth and latency
  bitRate: 10_000_000,
  maxFps: 0, // 0 = no cap: follow the phone's own refresh rate (e.g. 120 Hz)
  audio: true, // Android 11+; the phone's sound plays on the PC instead of the phone
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openSocket(port) {
  return new Promise((resolve, reject) => {
    const s = tcpConnect({ host: '127.0.0.1', port }, () => {
      s.off('error', reject);
      s.setNoDelay(true);
      resolve(s);
    });
    s.once('error', reject);
  });
}

/**
 * Wait for the 1-byte "hello" the phone sends on the first socket once its server accepted it.
 * Resolves with any bytes that arrived after it; rejects if the socket closes first (server not
 * listening yet: adb accepts the TCP connection anyway, then drops it).
 */
function readDummyByte(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    const done = (fn, arg) => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('close', onClose);
      socket.off('error', onClose);
      fn(arg);
    };
    const onData = (chunk) => {
      socket.pause();
      done(resolve, chunk.subarray(1));
    };
    const onClose = () => done(reject, new Error('closed'));
    const timer = setTimeout(() => done(reject, new Error('timeout')), timeoutMs);
    socket.on('data', onData);
    socket.once('close', onClose);
    socket.once('error', onClose);
  });
}

/**
 * Events: 'name' (string), 'codec' (string), 'session' ({width,height}), 'packet' ({config,keyFrame,pts,data}),
 *         'audio-codec' (string), 'audio-packet' ({config,pts,data}), 'audio-disabled' (string),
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
    this.packets = 0;
  }

  async start() {
    const { serial } = this;
    const o = this.options;
    await adb(['push', this.serverFile, DEVICE_SERVER_PATH], { serial, timeout: 30000 });

    // "Forward" tunnel: the phone's server listens, the PC connects. The PC opens the sockets one
    // at a time, so the phone accepts them in a known order (video, audio, control). The opposite
    // direction ("reverse") can deliver them out of order over Wi-Fi.
    const port = Number((await adb(['forward', 'tcp:0', `localabstract:${this.socketName}`], { serial })).trim());
    if (!port) throw new Error('adb could not set up the connection tunnel');
    this.forwardPort = port;

    const args = [
      'shell',
      `CLASSPATH=${DEVICE_SERVER_PATH}`,
      'app_process', '/', 'com.genymobile.scrcpy.Server', SERVER_VERSION,
      `scid=${this.scid}`,
      'log_level=info',
      'tunnel_forward=true',
      `audio=${o.audio}`,
      ...(o.audio ? ['audio_codec=opus', 'audio_bit_rate=128000'] : []),
      'video_codec=h264',
      `max_size=${o.maxSize}`,
      `video_bit_rate=${o.bitRate}`,
      ...(o.maxFps ? [`max_fps=${o.maxFps}`] : []),
      'clipboard_autosync=true',
    ];
    this.proc = adbSpawn(args, { serial });
    const log = (d) => {
      this.serverLog = (this.serverLog + d.toString()).slice(-8000);
      // scrcpy retries with safer encoder settings first; this line means it gave up.
      if (!this.packets && /ERROR: Capture\/encoding error/.test(this.serverLog)) {
        this.close(new Error('The device could not capture its screen.'));
      }
    };
    this.proc.stdout.on('data', log);
    this.proc.stderr.on('data', log);
    this.proc.on('exit', (code) => {
      if (!this.closed) this.close(new Error(`The phone-side server stopped (code ${code}).\n${this.serverLog.trim()}`));
    });

    let video, audio, control, videoLeftover;
    try {
      // The server takes a moment to start listening: retry until it sends its hello byte.
      const deadline = Date.now() + CONNECT_TIMEOUT_MS;
      for (;;) {
        if (this.closed) throw new Error('Session closed');
        const s = await openSocket(port);
        try {
          videoLeftover = await readDummyByte(s, 2000);
          video = s;
          break;
        } catch {
          s.destroy();
          if (Date.now() > deadline) {
            throw new Error(`The phone did not answer within ${CONNECT_TIMEOUT_MS / 1000}s.\n${this.serverLog.trim()}`);
          }
          await sleep(150);
        }
      }
      if (o.audio) audio = await openSocket(port);
      control = await openSocket(port);
    } catch (err) {
      video?.destroy();
      audio?.destroy();
      this.close(err);
      throw err;
    } finally {
      // Established connections survive removing the tunnel.
      adb(['forward', '--remove', `tcp:${port}`], { serial }).catch(() => {});
    }
    if (this.closed) {
      for (const s of [video, audio, control]) s?.destroy();
      return;
    }
    this.video = video;
    this.audio = audio;
    this.control = control;

    const videoParser = new VideoStreamParser({
      onDeviceName: (name) => this.emit('name', name),
      onCodec: (codec) => this.emit('codec', codec),
      onSession: (s) => this.emit('session', s),
      onPacket: (p) => {
        this.packets++;
        this.emit('packet', p);
      },
      onError: (err) => this.close(err),
    });
    if (videoLeftover?.length) videoParser.push(videoLeftover);
    video.on('data', (d) => videoParser.push(d));
    video.resume();

    if (audio) {
      const audioParser = new AudioStreamParser({
        onCodec: (codec) => this.emit('audio-codec', codec),
        onPacket: (p) => this.emit('audio-packet', p),
        onDisabled: (reason) => this.emit('audio-disabled', reason),
      });
      audio.on('data', (d) => audioParser.push(d));
      // Losing audio alone must not end the session: video and control keep going.
      audio.on('error', () => {});
    }

    const deviceParser = new DeviceMessageParser({
      onClipboard: (text) => this.emit('clipboard', text),
      onError: (err) => this.close(err),
    });
    control.on('data', (d) => deviceParser.push(d));

    for (const s of [video, control]) {
      s.on('error', (err) => this.close(err));
      // The server's explanation (if any) can arrive on adb's output just after the socket closes.
      s.on('close', () => setTimeout(() => this.close(null), 700));
    }
  }

  /** Send one serialized control message (built in the device window). */
  send(buf) {
    if (!this.closed && this.control?.writable) this.control.write(buf);
  }

  close(err = null) {
    if (this.closed) return;
    if (!err && !this.packets && /ERROR: (Capture\/encoding error|MediaCodec error)/.test(this.serverLog)) {
      err = new Error('The device could not capture its screen.');
    }
    this.closed = true;
    this.video?.destroy();
    this.audio?.destroy();
    this.control?.destroy();
    this.proc?.kill();
    this.emit('closed', err);
  }
}
