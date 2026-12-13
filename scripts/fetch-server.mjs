// Downloads the scrcpy phone-side server (Apache-2.0, https://github.com/Genymobile/scrcpy)
// into vendor/ and checks its SHA-256. A-Link pushes this file to the phone when it connects.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SERVER_VERSION, SERVER_SHA256 } from '../src/main/server-version.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'vendor', 'scrcpy-server');
const url = `https://github.com/Genymobile/scrcpy/releases/download/v${SERVER_VERSION}/scrcpy-server-v${SERVER_VERSION}`;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

if (existsSync(target) && sha256(readFileSync(target)) === SERVER_SHA256) {
  console.log(`scrcpy-server v${SERVER_VERSION} already present.`);
  process.exit(0);
}

console.log(`Downloading scrcpy-server v${SERVER_VERSION}...`);
const res = await fetch(url);
if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} for ${url}`);
const buf = Buffer.from(await res.arrayBuffer());
const got = sha256(buf);
if (got !== SERVER_SHA256) {
  throw new Error(`Checksum mismatch for scrcpy-server: expected ${SERVER_SHA256}, got ${got}`);
}
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, buf);
console.log(`Saved ${target}`);
