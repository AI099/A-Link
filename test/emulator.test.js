import assert from 'node:assert/strict';
import { test } from 'node:test';

import { androidVersion, countDisplayCrashes, fixAvdTarget, pickDeviceProfile, pickSystemImage } from '../src/main/emulator.js';

const list = `
  system-images;android-36.1;google_apis_playstore;x86_64 | 3 | Google Play Intel x86_64 Atom System Image
  system-images;android-37.0;google_apis_playstore;x86_64 | 8 | Google Play Intel x86_64 Atom System Image
  system-images;android-37.0;google_apis_playstore_ps16k;x86_64 | 8 | 16 KB Page Size Google Play
  system-images;android-37.2;google_apis_playstore_ps16k;x86_64 | 7 | 16 KB Page Size Google Play
  system-images;android-38.0-beta1;google_apis_playstore_ps16k;x86_64 | 1 | beta
  system-images;android-CANARY;google_apis_playstore_ps16k;x86_64 | 15 | canary
  system-images;android-37.0;google_apis_playstore;arm64-v8a | 8 | arm
`;

test('picks the newest stable Android with Google Play and standard pages', () => {
  assert.deepEqual(pickSystemImage(list, 'x86_64'), { pkg: 'system-images;android-37.0;google_apis_playstore;x86_64', api: 37, minor: 0, ps16k: false });
});

test('falls back to a 16 KB image when that is all the newest version has', () => {
  const only16k = 'system-images;android-37.2;google_apis_playstore_ps16k;x86_64 | 7 |\nsystem-images;android-36.0;google_apis_playstore;x86_64 | 1 |';
  assert.equal(pickSystemImage(only16k, 'x86_64').pkg, 'system-images;android-37.2;google_apis_playstore_ps16k;x86_64');
});

test('ARM computers get ARM images', () => {
  assert.equal(pickSystemImage(list, 'arm64-v8a').pkg, 'system-images;android-37.0;google_apis_playstore;arm64-v8a');
});

test('android version names', () => {
  assert.equal(androidVersion(37), '17');
  assert.equal(androidVersion(36), '16');
  assert.equal(androidVersion(35), '15');
});

test('device profile: newest Pixel phone', () => {
  assert.equal(pickDeviceProfile('tv_1080p\npixel_7\npixel_9\npixel_9a\npixel_9_pro_fold\npixel_tablet\npixel_8'), 'pixel_9');
});

test('only display-service crashes count towards the crash loop, not screenshots', () => {
  const log = [
    "12-13 14:48:57.189  1350  1350 F DEBUG   : Cmdline: /system/bin/surfaceflinger",
    "12-13 14:48:57.192  1350  1350 F DEBUG   : Abort message: 'Assertion failed: !rcEnc->featureInfo()->hasReadColorBufferDma'",
    "12-13 15:27:47.586  3609  3609 F DEBUG   : Cmdline: screencap -p",
    "12-13 15:27:47.590  3609  3609 F DEBUG   : Abort message: 'Assertion failed: !rcEnc->featureInfo()->hasReadColorBufferDma'",
    "12-13 14:49:10.319  2125  2125 F DEBUG   : Cmdline: /system/bin/surfaceflinger",
    "12-13 14:49:10.319  2125  2125 F DEBUG   : Abort message: 'Assertion failed: !rcEnc->featureInfo()->hasReadColorBufferDma'",
  ].join('\n');
  assert.equal(countDisplayCrashes(log), 2);
  assert.equal(countDisplayCrashes(''), 0);
});

test('fixAvdTarget replaces the android-0 avdmanager writes with the real API level', () => {
  const ini = 'avd.ini.encoding=UTF-8\npath=C:\\avd\\x.avd\ntarget=android-0\n';
  assert.equal(fixAvdTarget(ini, 37), 'avd.ini.encoding=UTF-8\npath=C:\\avd\\x.avd\ntarget=android-37\n');
  assert.equal(fixAvdTarget('target=android-37\n', 37), null);
  assert.equal(fixAvdTarget('path=x\n', 36), 'path=x\ntarget=android-36\n');
  assert.equal(fixAvdTarget('target=android-0\n', null), null);
});