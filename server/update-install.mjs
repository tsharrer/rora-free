// Desktop side of updates: saving the license key, downloading a new installer and opening it
// in Claude, and fetching a new self-host package for Rora Cloud. Claude desktop extensions
// can't replace themselves silently, so the user always clicks Install in Claude.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { configDir, loadConfig, saveConfig } from './config.mjs';
import { UPDATES } from './branding.mjs';
import { VERSION } from './version.mjs';
import { checkForUpdate, licenseFrom, maskLicenseKey, normalizeLicenseKey } from './updates.mjs';
import { readZip } from './zip.mjs';
import { EDITION } from './edition.mjs';

// In the free edition a valid license key means the full version is waiting, whatever its number.
function withUpgrade(check, edition) {
  if (edition !== 'free' || !check?.enabled || check.error || check.needs_license || check.license_invalid) return check;
  return { ...check, upgrade_ready: true, update_available: true };
}

export function updateStatus({ edition = EDITION } = {}) {
  const config = loadConfig();
  const key = licenseFrom(config, process.env);
  return {
    enabled: Boolean(UPDATES?.endpoint),
    version: VERSION,
    edition,
    license: maskLicenseKey(key),
    from: UPDATES?.endpoint ? { name: UPDATES.name, contact: UPDATES.contact } : null,
  };
}

// Saves (or with "" removes) the license key, then checks it right away so a typo shows at once.
export async function setLicense(input, { fetchImpl, edition = EDITION } = {}) {
  if (!UPDATES?.endpoint) throw new Error('This copy of Rora doesn\'t use license keys or check for updates.');
  const key = normalizeLicenseKey(input);
  const config = loadConfig();
  if (key) config.license = key; else delete config.license;
  saveConfig(config);
  if (!key) return { ...updateStatus({ edition }), removed: true };
  const check = withUpgrade(await checkForUpdate({ licenseKey: key, fetchImpl }), edition);
  return { ...updateStatus({ edition }), check };
}

export async function checkNow({ install = 'desktop', fetchImpl, edition = EDITION } = {}) {
  return withUpgrade(await checkForUpdate({ licenseKey: licenseFrom(loadConfig(), process.env), install, fetchImpl }), edition);
}

async function download(check, fetchImpl) {
  if (!check.download?.url) throw new Error('No download link came back. Try again in a minute.');
  const doFetch = fetchImpl ?? globalThis.fetch;
  const response = await doFetch(check.download.url);
  if (!response.ok) throw new Error(`The download failed (${response.status}). Try again, or email ${UPDATES.contact}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (check.download.sha256 && digest !== check.download.sha256) throw new Error('The download was damaged on the way (checksum mismatch). Nothing was installed. Try again.');
  return bytes;
}

function downloadsDir() {
  const folder = join(homedir(), 'Downloads');
  return existsSync(folder) ? folder : tmpdir();
}

// Downloads the newest installer and opens it, which shows Claude's own Install button.
// In the free edition this is the upgrade: it always downloads the full version.
export async function installDesktopUpdate({ fetchImpl, folder = downloadsDir(), open, force = false, edition = EDITION } = {}) {
  if (edition === 'free') force = true;
  const key = licenseFrom(loadConfig(), process.env);
  if (!key) throw new Error('Add your license key first. It\'s on your receipt and the page you downloaded Rora from.');
  const check = await checkForUpdate({ licenseKey: key, install: 'desktop', includeDownload: force, fetchImpl });
  if (check.error) throw new Error(check.error);
  if (!check.update_available && !force) return { up_to_date: true, version: VERSION };
  const bytes = await download(check, fetchImpl);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `inbox-hub-${check.latest}.mcpb`);
  writeFileSync(file, bytes);
  if (open) open(file);
  return { saved_to: file, version: check.latest, changes: check.changes ?? [], ...(edition === 'free' ? { upgrade: true, next: 'Click Install in Claude, then turn off or remove the free Rora plugin so the tools are not listed twice, and start a new chat.' } : {}) };
}

// Downloads the newest self-host package into a new folder, keeping your existing Cloudflare
// settings file (worker name, KV id) when you say where your current copy is.
export async function fetchCloudUpdate({ fetchImpl, into, previous, force = false } = {}) {
  const key = licenseFrom(loadConfig(), process.env);
  if (!key) throw new Error('Add your license key first: inbox-hub license IHUB-XXXX-XXXX-XXXX-XXXX-XXXX');
  const check = await checkForUpdate({ licenseKey: key, install: 'cloud', includeDownload: force, fetchImpl });
  if (check.error) throw new Error(check.error);
  if (!check.update_available && !force) return { up_to_date: true, version: VERSION };
  const files = readZip(await download(check, fetchImpl));
  const target = resolve(into ?? `inbox-hub-cloud-${check.latest}`);
  if (existsSync(join(target, 'cloud'))) throw new Error(`${target} already has a copy. Choose another folder with --into.`);
  const strip = files.every((f) => f.name.startsWith('inbox-hub-selfhost/')) ? 'inbox-hub-selfhost/'.length : 0;
  for (const { name, data } of files) {
    const path = join(target, name.slice(strip));
    if (!path.startsWith(target + sep)) throw new Error(`Unsafe path in update: ${name}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
  let keptConfig = null;
  const old = previous ? resolve(previous, 'cloud', 'wrangler.jsonc') : null;
  if (old && existsSync(old)) {
    // The new version's own settings file stays next to yours, in case a release adds a setting.
    copyFileSync(join(target, 'cloud', 'wrangler.jsonc'), join(target, 'cloud', 'wrangler.new-default.jsonc'));
    copyFileSync(old, join(target, 'cloud', 'wrangler.jsonc'));
    keptConfig = old;
  }
  return { folder: target, version: check.latest, kept_settings_from: keptConfig, changes: check.changes ?? [] };
}

// The installer a buyer downloads from the welcome page carries license.json, so Rora saves the
// key on first run and the buyer never has to paste it. Does nothing once a key is saved.
export function adoptBundledLicense({ file = new URL('../license.json', import.meta.url) } = {}) {
  try {
    const config = loadConfig();
    if (config.license || !existsSync(file)) return null;
    const key = normalizeLicenseKey(JSON.parse(readFileSync(file, 'utf8')).license);
    if (!key) return null;
    config.license = key;
    saveConfig(config);
    return key;
  } catch {
    return null; // never let this get in the way of email
  }
}

// After an upgrade, the free plugin and the full version can both be installed. The full version
// leaves a note each time it starts; the free one then steps aside so tools aren't listed twice.
const FULL_MARKER = 'full-version.json';
const MARKER_DAYS = 14;

export function markFullInstalled(version = VERSION) {
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), FULL_MARKER), `${JSON.stringify({ version, at: new Date().toISOString() })}\n`);
  } catch { /* best effort */ }
}

export function fullVersionInstalled(now = Date.now()) {
  try {
    const path = join(configDir(), FULL_MARKER);
    return now - statSync(path).mtimeMs < MARKER_DAYS * 86400e3;
  } catch {
    return false;
  }
}
