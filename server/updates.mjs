// Update checks. Works on the desktop and in the cloud copy (plain fetch, no Node APIs).
// Nothing is checked unless this copy has an update address (branding.mjs) and the user
// added a license key; a failed check never gets in the way of email.

import { UPDATES } from './branding.mjs';
import { VERSION } from './version.mjs';

const TIMEOUT_MS = 8000;
const CACHE_MS = 12 * 60 * 60 * 1000;
export function normalizeLicenseKey(input) {
  let compact = String(input ?? '').trim().toUpperCase().replace(/[\s-]/g, '');
  if (!compact) return '';
  if (compact.length === 20) compact = `IHUB${compact}`;
  if (!/^IHUB[0-9A-Z]{20}$/.test(compact)) {
    throw new Error('That doesn\'t look like an Rora license key. It looks like IHUB-XXXX-XXXX-XXXX-XXXX-XXXX and is on your receipt.');
  }
  return compact.match(/.{4}/g).join('-');
}

// Shows enough to recognize a key without printing it whole.
export function maskLicenseKey(key) {
  return key ? `IHUB-…-${String(key).slice(-4)}` : null;
}

export function licenseFrom(config, env = {}) {
  return env.INBOX_HUB_LICENSE || config?.license || '';
}

export async function checkForUpdate({
  licenseKey, install = 'desktop', includeDownload = false, version = VERSION, updates = UPDATES, fetchImpl,
} = {}) {
  if (!updates?.endpoint) return { enabled: false, current: version };
  if (!licenseKey) return { enabled: true, current: version, needs_license: true };
  const doFetch = fetchImpl ?? globalThis.fetch; // never call fetch as a method (Cloudflare "Illegal invocation")
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await doFetch(updates.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': `inbox-hub/${version}` },
      body: JSON.stringify({ license_key: licenseKey, version, install, include_download: includeDownload }),
      signal: controller.signal,
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 403) return { enabled: true, current: version, license_invalid: true, error: body.message || 'That license key isn\'t valid.' };
    if (!response.ok) return { enabled: true, current: version, error: body.message || body.error || `Update check failed (${response.status}).` };
    return { enabled: true, ...body, current: version };
  } catch (error) {
    return { enabled: true, current: version, error: error.name === 'AbortError' ? 'The update check timed out.' : `Couldn't check for updates: ${error.message}` };
  } finally {
    clearTimeout(timer);
  }
}

// A cached check for list_inboxes: at most one network call per 12 hours per key, shared by every
// request this process (or Cloudflare isolate) handles.
const sharedCache = new Map();

export function createUpdateNotifier({ install = 'desktop', fetchImpl, updates = UPDATES, version = VERSION, now = () => Date.now(), cache = sharedCache } = {}) {
  return async function updateNotice(licenseKey) {
    // A server someone hosts for you is updated by them, so it never nags you.
    if (!updates?.endpoint || !licenseKey || install === 'hosted') return null;
    const id = `${updates.endpoint}|${install}|${version}|${licenseKey}`;
    let cached = cache.get(id);
    if (!cached || now() - cached.at > CACHE_MS) {
      const result = await checkForUpdate({ licenseKey, install, updates, version, fetchImpl });
      // Offline or a hiccup: try again in about 30 minutes instead of 12 hours.
      cached = { at: result.error ? now() - CACHE_MS + 30 * 60 * 1000 : now(), result };
      cache.set(id, cached);
    }
    const r = cached.result;
    if (r.license_invalid) return { problem: 'The Rora license key was not accepted, so updates are off. The owner can fix it on the setup page.' };
    if (!r.update_available) return null;
    return {
      latest: r.latest,
      current: version,
      whats_new: (r.changes ?? []).flatMap((c) => c.notes ?? []),
      how_to_update: install === 'cloud'
        ? 'On the computer where this server was set up, run: inbox-hub update --cloud'
        : 'Open the Rora setup page (open_inbox_setup) and click Update, or run: inbox-hub update',
      tell_user: `Mention once, briefly, that Rora ${r.latest} is available.`,
    };
  };
}
