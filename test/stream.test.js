import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DeviceMessageParser, VideoStreamParser } from '../src/main/stream.js';
import { parseDevices, parseMdns } from '../src/main/adb.js';

function collect() {
  const events = [];
  const handlers = {
    onDeviceName: (n) => events.push(['name', n]),
    onCodec: (c) => events.push(['codec', c]),
    onSession: (s) => events.push(['session', s]),
    onPacket: (p) => events.push(['packet', { ...p, data: [...p.data] }]),
    onError: (e) => events.push(['error', e.message]),
  };
  return { events, handlers };
}

function videoStream() {
  const name = Buffer.alloc(64);
  name.write('Pixel 9');
  const codec = Buffer.alloc(4);
  codec.writeUInt32BE(0x68323634);
  const session = Buffer.alloc(12);
  session.writeUInt32BE(0x80000000, 0);
  session.writeUInt32BE(1080, 4);
  session.writeUInt32BE(2400, 8);
  const cfgHead = Buffer.alloc(12);
  cfgHead.writeBigUInt64BE(1n << 62n, 0);
  cfgHead.writeUInt32BE(3, 8);
  const cfg = Buffer.from([7, 8, 9]);
  const keyHead = Buffer.alloc(12);
  keyHead.writeBigUInt64BE((1n << 61n) | 123456n, 0);
  keyHead.writeUInt32BE(2, 8);
  const key = Buffer.from([1, 2]);
  return Buffer.concat([name, codec, session, cfgHead, cfg, keyHead, key]);
}

const expected = [
  ['name', 'Pixel 9'],
  ['codec', 'h264'],
  ['session', { width: 1080, height: 2400, clientResized: false }],
  ['packet', { config: true, keyFrame: false, pts: 0n, data: [7, 8, 9] }],
  ['packet', { config: false, keyFrame: true, pts: 123456n, data: [1, 2] }],
];

test('video stream parsed in one chunk', () => {
  const { events, handlers } = collect();
  new VideoStreamParser(handlers).push(videoStream());
  assert.deepEqual(events, expected);
});

test('video stream parsed one byte at a time', () => {
  const { events, handlers } = collect();
  const p = new VideoStreamParser(handlers);
  for (const b of videoStream()) p.push(Buffer.from([b]));
  assert.deepEqual(events, expected);
});

test('video stream reports a disabled stream', () => {
  const { events, handlers } = collect();
  new VideoStreamParser(handlers).push(Buffer.concat([Buffer.alloc(64), Buffer.from([0, 0, 0, 1])]));
  assert.equal(events[1][0], 'error');
});

test('device clipboard message, split across chunks', () => {
  const got = [];
  const p = new DeviceMessageParser({ onClipboard: (t) => got.push(t), onError: (e) => got.push(e) });
  const msg = Buffer.concat([Buffer.from([0, 0, 0, 0, 5]), Buffer.from('hello'), Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 9])]);
  p.push(msg.subarray(0, 3));
  p.push(msg.subarray(3, 8));
  p.push(msg.subarray(8));
  assert.deepEqual(got, ['hello']);
});

test('adb devices -l parsing', () => {
  const out = [
    'List of devices attached',
    'R5CT1234ABC            device usb:1-1 product:a55 model:SM_A556B device:a55 transport_id:1',
    '192.168.1.40:41235     device product:husky model:Pixel_8_Pro device:husky transport_id:2',
    'adb-28131FDH2000ZJ-abc123._adb-tls-connect._tcp device product:x model:Pixel_9 device:x transport_id:3',
    'emulator-5554 unauthorized transport_id:4',
    '',
  ].join('\r\n');
  const d = parseDevices(out);
  assert.equal(d.length, 4);
  assert.deepEqual(d[0], { serial: 'R5CT1234ABC', state: 'device', model: 'SM A556B', product: 'a55', wireless: false });
  assert.equal(d[1].wireless, true);
  assert.equal(d[1].model, 'Pixel 8 Pro');
  assert.equal(d[2].wireless, true);
  assert.equal(d[3].state, 'unauthorized');
});

test('adb mdns services parsing', () => {
  const out = [
    'List of discovered mdns services',
    'adb-28131FDH2000ZJ-abc123\t_adb-tls-connect._tcp\t192.168.1.40:41235',
    'a-link-1a2b3c\t_adb-tls-pairing._tcp\t192.168.1.40:37001',
  ].join('\n');
  assert.deepEqual(parseMdns(out), [
    { name: 'adb-28131FDH2000ZJ-abc123', type: 'connect', address: '192.168.1.40:41235' },
    { name: 'a-link-1a2b3c', type: 'pairing', address: '192.168.1.40:37001' },
  ]);
});
