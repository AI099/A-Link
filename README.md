# A-Link

Run your phone or tablet in its own window on your computer, over Wi-Fi, and use it with your mouse and keyboard while you work in other apps.

**Status:** early (v0.1). Android over Wi-Fi works; see the [roadmap](#roadmap).

## What it does

- Shows your Android phone's screen live in a resizable window (one window per device), at up to the phone's own refresh rate (e.g. 120 Hz).
- Plays the phone's sound on your computer (Android 11+). While mirroring, the sound comes out of the PC instead of the phone, like Bluetooth headphones. A mute button is in the toolbar.
- Click to tap, drag to swipe, scroll wheel to scroll, type with your keyboard.
- Right-click = Back, middle-click = Home, mouse side buttons = Back / Recent apps.
- Clipboard sync: copy on the phone and paste on the PC; press Ctrl+V in the phone window to paste your PC clipboard.
- Toolbar: Back, Home, Recents, notifications, rotate, turn the phone's own screen off while mirroring, keep the window on top.
- Pair over Wi-Fi with a QR code. No app to install on the phone.
- **Virtual phones:** one click sets up Google's Android Emulator with the newest Android and the Play Store. It runs in the emulator's own window, with its extended controls (GPS location, sensors, battery, camera, fingerprint). "Show in A-Link" mirrors it into an A-Link window too. Google's avdmanager records Android versions like "37.0" as `target=android-0`. The emulator then sets up graphics for the wrong Android version, and every screen readback (screenshots, the Recents thumbnails saved when you leave an app) crashes Android and restarts it. A-Link writes the real API level into the virtual phone's settings before every start, and also sets 3-button navigation on the first start (about a minute, once).

## Known limits

- **Some apps show black.** Streaming apps (Netflix, Peacock, Disney+…) play DRM-protected video, and banking or password apps mark their screens as secure. Android hides that content from every screen capture, its own recorder included. A-Link tells you when this is happening; it does not try to get around it.

## Requirements

- Android 11 or newer (for wireless pairing), with **Wireless debugging** turned on.
- The phone and the computer on the same Wi-Fi network.
- Windows, macOS or Linux, with [Node.js](https://nodejs.org) 20+ to run from source.

Virtual phones also need the Android SDK command-line tools and Java, which come with [Android Studio](https://developer.android.com/studio), plus hardware virtualization (on Windows: "Windows Hypervisor Platform").

## Run from source

```bash
npm install     # also downloads and checksums the phone-side server
npm start
```

If adb (Google's Android connection tool) isn't installed, A-Link offers to download it for you.

## Connect your phone

1. On the phone, open **Settings → About phone** and tap **Build number** 7 times to unlock Developer options.
2. Open **Settings → System → Developer options → Wireless debugging** and turn it on.
3. In A-Link, click **Show QR code**. On the phone, tap **Pair device with QR code** and scan it.
4. Your phone appears under **Your devices**. Click **Open**.

If the QR code doesn't work (some networks block device discovery), use **Pair device with pairing code** on the phone and type the address and code into A-Link.

## How it works

A-Link uses adb's wireless debugging to start a small server on the phone: the open-source [scrcpy](https://github.com/Genymobile/scrcpy) server. That server streams the screen as H.264 video and accepts input events. The desktop app is built with Electron. It decodes the video with the computer's hardware decoder (WebCodecs) and sends your mouse and keyboard input back.

```
src/main/       Electron main process: adb, device sessions, windows
  adb.js        finding/running adb, device lists, Wi-Fi pairing
  emulator.js   installing, creating and starting virtual phones (Android Emulator)
  session.js    starts the phone-side server and opens the video + control sockets
  stream.js     parses the video stream and phone→PC messages
src/preload/    the narrow bridge between windows and the main process
src/renderer/
  launcher/     the main window: devices and pairing
  device/       a phone window: video decoding, mouse/keyboard → control messages
test/           protocol tests (npm run check)
```

## Roadmap

- [x] Android over Wi-Fi: video, touch, keyboard, clipboard, QR pairing
- [x] Phone audio on the PC
- [x] Virtual phones (Android Emulator) with the newest Android
- [ ] Option to keep sound playing on the phone too (Android 13+)
- [ ] Several devices at once with automatic reconnect, saved devices
- [ ] Drag and drop files to install APKs or copy files to the phone
- [ ] Installer builds for Windows, macOS and Linux
- [ ] iPhone / iPad: view-only via AirPlay (Apple does not allow remote control)

## Third-party software

- **scrcpy server** © Genymobile and Romain Vimont, [Apache License 2.0](https://github.com/Genymobile/scrcpy/blob/master/LICENSE). Downloaded at install time from the official scrcpy release and verified by SHA-256. A-Link's client code is a separate implementation of its protocol.
- **adb** (Android SDK Platform-Tools) © Google, used under Google's terms. Not bundled; A-Link uses your installed copy or downloads it from Google.
- **Android Emulator and system images** © Google, under the Android SDK License. Not bundled; installed into your Android SDK with Google's sdkmanager.
