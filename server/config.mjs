// Account storage. Each user keeps their own accounts and secrets on their own
// computer; nothing is hardcoded, so the same plugin works for anyone.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function configDir() {
  if (process.env.INBOX_HUB_HOME) return process.env.INBOX_HUB_HOME;
  const base = process.env.XDG_CONFIG_HOME || (process.platform === 'win32'
    ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    : join(homedir(), '.config'));
  return join(base, 'inbox-hub');
}

export function configPath() {
  return join(configDir(), 'accounts.json');
}

// For cloud or scheduled runs with no config file: put the output of
// `inbox-hub export` in the INBOX_HUB_ACCOUNTS secret (base64 or raw JSON).
function configFromEnv() {
  const value = process.env.INBOX_HUB_ACCOUNTS;
  if (!value) return null;
  const text = value.trim().startsWith('{') ? value : Buffer.from(value, 'base64').toString('utf8');
  return JSON.parse(text);
}

export function loadConfig() {
  const fromEnv = configFromEnv();
  if (fromEnv && !existsSync(configPath())) return { version: 1, oauthClients: {}, accounts: [], ...fromEnv };
  const file = configPath();
  if (!existsSync(file)) return { version: 1, oauthClients: {}, accounts: [] };
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  return { version: 1, oauthClients: {}, accounts: [], ...parsed };
}

export function saveConfig(config) {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = configPath();
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  try { chmodSync(file, 0o600); } catch { /* Windows */ }
}

export function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'account';
}

// Find one account by id, label or email address (case-insensitive).
export function findAccount(config, key) {
  const wanted = String(key ?? '').trim().toLowerCase();
  const match = config.accounts.find((account) =>
    [account.id, account.label, account.email].some((value) => String(value ?? '').toLowerCase() === wanted));
  if (!match) {
    const known = config.accounts.map((account) => `"${account.label}"`).join(', ') || 'none yet';
    throw new Error(`No inbox named "${key}". Connected inboxes: ${known}.`);
  }
  return match;
}

// "all", "", undefined or "*" mean every account; otherwise a single account or a list.
export function selectAccounts(config, key) {
  if (key === undefined || key === null || key === '' || key === 'all' || key === '*') return config.accounts;
  const keys = Array.isArray(key) ? key : String(key).split(',');
  return keys.map((k) => findAccount(config, k));
}

export function publicAccount(account) {
  return {
    id: account.id,
    label: account.label,
    email: account.email,
    provider: account.provider,
    can_send: Boolean(account.allowSend),
    // Google Drive: through "Sign in with Google" or a Drive bridge in the owner's own account.
    drive: account.provider === 'gmail' || Boolean(account.driveBridge?.url),
    ...(account.driveBridge?.url ? { drive_via: 'bridge' } : account.provider === 'gmail' ? { drive_via: 'google sign-in' } : {}),
    ...(account.sendOnlyTo?.length ? { send_only_to: account.sendOnlyTo } : {}),
  };
}

// Where the user's daily report (briefing / dashboard) goes, chosen on the setup page.
export function publicDailyReport(config) {
  const r = config.dailyReport;
  if (!r?.sendTo) return null;
  const from = config.accounts.find((a) => a.id === r.fromInbox);
  return {
    send_to: r.sendTo,
    from_inbox: from ? from.label : null,
    show_in_chat: r.showInChat !== false,
    ...(from ? {} : { problem: 'The inbox chosen to send the daily report is no longer connected. Pick another on the setup page.' }),
  };
}
