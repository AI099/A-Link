// The scrcpy server and A-Link's client must speak the exact same protocol version.
// When upgrading, update both values and re-check src/main/stream.js and the control
// messages in src/renderer/device/control.js against scrcpy's doc/develop.md.
export const SERVER_VERSION = '5.1';
export const SERVER_SHA256 = '7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739';
