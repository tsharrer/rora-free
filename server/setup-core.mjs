// Connecting and managing inboxes. Shared by the setup page, the CLI and the MCP server.
// Never writes to stdout: inside the MCP server, stdout is the protocol channel.

import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { findAccount, loadConfig, publicAccount, publicDailyReport, saveConfig, slugify } from './config.mjs';
import { GMAIL_SCOPES, GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL } from './providers/gmail.mjs';
import { bridgeOwner, checkBridge } from './providers/drive.mjs';
import { ImapProvider } from './providers/imap.mjs';
import { MS_AUTH_URL, MS_SCOPES, MS_TOKEN_URL } from './providers/outlook.mjs';
import { createTools } from './tools.mjs';
import { HOSTED_BY, MICROSOFT_CLIENT_ID } from './branding.mjs';
export { setRules, setSnippet, setTimeZone, setVips } from './preferences.mjs';

export const IMAP_PRESETS = {
  gmail: { name: 'Gmail / Google Workspace', imap: { host: 'imap.gmail.com', port: 993 }, smtp: { host: 'smtp.gmail.com', port: 465 } },
  icloud: { name: 'iCloud Mail', imap: { host: 'imap.mail.me.com', port: 993 }, smtp: { host: 'smtp.mail.me.com', port: 587 } },
  yahoo: { name: 'Yahoo Mail', imap: { host: 'imap.mail.yahoo.com', port: 993 }, smtp: { host: 'smtp.mail.yahoo.com', port: 465 } },
  fastmail: { name: 'Fastmail', imap: { host: 'imap.fastmail.com', port: 993 }, smtp: { host: 'smtp.fastmail.com', port: 465 } },
  zoho: { name: 'Zoho Mail', imap: { host: 'imap.zoho.com', port: 993 }, smtp: { host: 'smtp.zoho.com', port: 465 } },
};

export function guessPreset(email) {
  const domain = String(email).split('@')[1]?.toLowerCase() ?? '';
  if (/^(gmail|googlemail)\.com$/.test(domain)) return 'gmail';
  if (/^(icloud|me|mac)\.com$/.test(domain)) return 'icloud';
  if (/^(yahoo|ymail)\./.test(domain)) return 'yahoo';
  if (/^(fastmail)\./.test(domain)) return 'fastmail';
  if (/^(zoho|zohomail)\./.test(domain)) return 'zoho';
  return null;
}

// How to open a link or file in the default app on each platform. Windows uses
// rundll32's FileProtocolHandler, not `cmd /c start`, so cmd never parses the address
// (an "&" would cut it off) and paths with spaces, like C:\Users\Jane Doe\Downloads, work.
export function browserCommand(target, platform = process.platform) {
  if (platform === 'darwin') return { command: 'open', args: [target] };
  if (platform === 'win32') return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', target] };
  return { command: 'xdg-open', args: [target] };
}

export function openBrowser(url) {
  const { command, args } = browserCommand(url);
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* the caller also shows the link */ }
}

// A name when the owner leaves it blank: the business name from a custom domain
// (hello@ridgeroofing.com -> "Ridgeroofing"), or the address itself for gmail.com, outlook.com and so on.
const PERSONAL_DOMAINS = /^(gmail|googlemail|outlook|hotmail|live|msn|icloud|me|mac|yahoo|ymail|aol|zoho|zohomail|fastmail|proton|protonmail|gmx|mail)\./i;
export function defaultLabel(email) {
  const domain = String(email ?? '').split('@')[1] ?? '';
  if (!domain || PERSONAL_DOMAINS.test(domain)) return String(email ?? '').trim();
  const name = domain.split('.')[0];
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function uniqueId(config, label) {
  const base = slugify(label);
  let id = base;
  let n = 2;
  while (config.accounts.some((a) => a.id === id)) { id = `${base}-${n}`; n += 1; }
  return id;
}

export function upsertAccount(config, account) {
  const existing = config.accounts.findIndex((a) => a.label.toLowerCase() === account.label.toLowerCase()
    || (a.email && account.email && a.email.toLowerCase() === account.email.toLowerCase() && a.provider === account.provider));
  if (existing >= 0) {
    const previous = config.accounts[existing];
    // Switching sign-in type (say app password -> Sign in with Google) drops the old
    // password and server settings but keeps the inbox's id and sending rules.
    const kept = previous.provider === account.provider ? previous : Object.fromEntries(
      ['id', 'label', 'displayName', 'allowSend', 'sendOnlyTo', 'driveBridge'].filter((k) => k in previous).map((k) => [k, previous[k]]));
    config.accounts[existing] = { ...kept, ...account, id: previous.id, allowSend: previous.allowSend };
    return { status: 'updated', account: config.accounts[existing] };
  }
  const created = { id: uniqueId(config, account.label), allowSend: false, ...account };
  config.accounts.push(created);
  return { status: 'added', account: created };
}

// ---------- OAuth app settings (Google client / Microsoft app) ----------

export function setupStatus() {
  const config = loadConfig();
  return {
    inboxes: config.accounts.map(publicAccount),
    daily_report: publicDailyReport(config),
    vips: config.vips ?? [],
    rules: config.rules ?? [],
    snippets: config.snippets ?? [],
    time_zone: config.timeZone ?? null,
    hosted_by: HOSTED_BY,
    google_ready: Boolean(config.oauthClients.google?.clientId || process.env.INBOX_HUB_GOOGLE_CLIENT_ID),
    microsoft_ready: Boolean(config.oauthClients.microsoft?.clientId || process.env.INBOX_HUB_MICROSOFT_CLIENT_ID || MICROSOFT_CLIENT_ID),
  };
}

export function saveGoogleClient(clientJson) {
  const parsed = typeof clientJson === 'string' ? JSON.parse(clientJson) : clientJson;
  const data = parsed.installed ?? parsed.web ?? parsed;
  if (!data?.client_id) throw new Error('That file has no client_id. Download the JSON of an OAuth client of type "Desktop app".');
  const config = loadConfig();
  config.oauthClients.google = { clientId: data.client_id, clientSecret: data.client_secret };
  saveConfig(config);
}

export function saveMicrosoftClient(clientId) {
  const id = String(clientId ?? '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('That does not look like an Application (client) ID. It has 36 characters like 1a2b3c4d-....');
  const config = loadConfig();
  config.oauthClients.microsoft = { clientId: id };
  saveConfig(config);
}

function googleClient(config) {
  if (!config.oauthClients.google?.clientId && process.env.INBOX_HUB_GOOGLE_CLIENT_ID) {
    return { clientId: process.env.INBOX_HUB_GOOGLE_CLIENT_ID, clientSecret: process.env.INBOX_HUB_GOOGLE_CLIENT_SECRET };
  }
  if (!config.oauthClients.google?.clientId) throw new Error('Google sign-in is not set up on this computer yet. Use an app password, or add your Google app first.');
  return config.oauthClients.google;
}

function microsoftClient(config) {
  if (!config.oauthClients.microsoft?.clientId && process.env.INBOX_HUB_MICROSOFT_CLIENT_ID) {
    return { clientId: process.env.INBOX_HUB_MICROSOFT_CLIENT_ID };
  }
  if (!config.oauthClients.microsoft?.clientId && MICROSOFT_CLIENT_ID) {
    // Saved like a buyer's own app ID, so the mail tools and a cloud export find it too.
    config.oauthClients.microsoft = { clientId: MICROSOFT_CLIENT_ID };
    saveConfig(config);
  }
  if (!config.oauthClients.microsoft?.clientId) throw new Error('Microsoft sign-in is not set up on this computer yet. Add your Microsoft app ID first.');
  return config.oauthClients.microsoft;
}

// ---------- OAuth: authorization code + PKCE on a loopback address ----------

export function browserSignIn({ authUrl, host, path, params, onUrl, timeoutMs = 5 * 60e3 }) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    let redirectUri;
    const server = createServer((req, res) => {
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname !== path || !url.searchParams.has('state')) { res.writeHead(404).end(); return; }
      const code = url.searchParams.get('state') === state ? url.searchParams.get('code') : null;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>Rora</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#16202E">${code
        ? '<h2>Inbox connected.</h2><p>You can close this tab and go back to Rora.</p>'
        : '<h2>Sign-in did not finish.</h2><p>Close this tab and try again in Rora.</p>'}</body>`);
      server.close();
      clearTimeout(timer);
      if (code) resolve({ code, redirectUri, verifier });
      else reject(new Error(`Sign-in was cancelled or failed (${url.searchParams.get('error_description') || url.searchParams.get('error') || 'state mismatch'}).`));
    });
    const timer = setTimeout(() => { server.close(); reject(new Error('Timed out after 5 minutes waiting for sign-in.')); }, timeoutMs);
    timer.unref?.();
    server.on('error', reject);
    // Bind to the same loopback name we give the provider, so the browser reaches us.
    server.listen(0, host, () => {
      redirectUri = `http://${host}:${server.address().port}${path === '/' ? '' : path}`;
      const query = new URLSearchParams({
        ...params,
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
      });
      onUrl(`${authUrl}?${query}`);
    });
  });
}

async function postForm(url, fields) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

export async function connectGmail({ label, email, displayName, onUrl }) {
  const config = loadConfig();
  const client = googleClient(config);
  const { code, redirectUri, verifier } = await browserSignIn({
    authUrl: GOOGLE_AUTH_URL,
    host: '127.0.0.1',
    path: '/callback',
    onUrl,
    params: {
      client_id: client.clientId,
      scope: GMAIL_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      ...(email ? { login_hint: email } : {}),
    },
  });
  const { ok, status, data } = await postForm(GOOGLE_TOKEN_URL, {
    grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier,
    client_id: client.clientId, ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
  });
  if (!ok || !data.refresh_token) throw new Error(`Google did not finish the sign-in (${data.error_description || data.error || status}).`);
  const profile = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { authorization: `Bearer ${data.access_token}` },
  }).then((r) => r.json());
  if (!profile.emailAddress) throw new Error('Signed in, but Gmail access was not granted. Try again and tick every box Google shows.');
  const fresh = loadConfig();
  const result = upsertAccount(fresh, {
    label: label || defaultLabel(profile.emailAddress), provider: 'gmail', email: profile.emailAddress, refreshToken: data.refresh_token,
    ...(displayName ? { displayName } : {}),
  });
  saveConfig(fresh);
  return { status: result.status, inbox: publicAccount(result.account) };
}

export async function connectOutlook({ label, email, displayName, onUrl }) {
  const config = loadConfig();
  const client = microsoftClient(config);
  const { code, redirectUri, verifier } = await browserSignIn({
    authUrl: MS_AUTH_URL,
    host: 'localhost',
    path: '/',
    onUrl,
    params: {
      client_id: client.clientId,
      scope: MS_SCOPES.join(' '),
      prompt: 'select_account',
      ...(email ? { login_hint: email } : {}),
    },
  });
  const { ok, status, data } = await postForm(MS_TOKEN_URL, {
    grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier,
    client_id: client.clientId, scope: MS_SCOPES.join(' '),
  });
  if (!ok || !data.refresh_token) throw new Error(`Microsoft did not finish the sign-in (${data.error_description || data.error || status}).`);
  const me = await fetch('https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName', {
    headers: { authorization: `Bearer ${data.access_token}` },
  }).then((r) => r.json());
  const address = me.mail || me.userPrincipalName;
  if (!address) throw new Error('Signed in, but could not read the mailbox address.');
  const fresh = loadConfig();
  const result = upsertAccount(fresh, {
    label: label || defaultLabel(address), provider: 'outlook', email: address, refreshToken: data.refresh_token,
    ...(displayName ? { displayName } : {}),
  });
  saveConfig(fresh);
  return { status: result.status, inbox: publicAccount(result.account) };
}

export async function connectImap({
  label, email, password, passwordEnv, username, displayName, preset, imapHost, imapPort, smtpHost, smtpPort, connect,
}) {
  if (!email || !email.includes('@')) throw new Error('Enter the full email address.');
  const presetName = preset || guessPreset(email);
  const chosen = presetName ? IMAP_PRESETS[presetName] : null;
  if (presetName && !chosen) throw new Error(`Unknown provider "${presetName}".`);
  const imap = { host: imapHost || chosen?.imap.host, port: Number(imapPort || chosen?.imap.port || 993) };
  const smtp = { host: smtpHost || chosen?.smtp.host, port: Number(smtpPort || chosen?.smtp.port || 465) };
  if (!imap.host || !smtp.host) throw new Error('Enter the incoming (IMAP) and outgoing (SMTP) server names from your email provider.');
  if (!password && !passwordEnv) throw new Error('Enter the app password.');
  const account = {
    label: label || defaultLabel(email), provider: 'imap', email,
    ...(username ? { username } : {}),
    imap, smtp,
    ...(displayName ? { displayName } : {}),
    ...(passwordEnv ? { passwordEnv } : { password: presetName === 'gmail' ? String(password).replace(/\s+/g, '') : String(password).trim() }),
  };
  // Check the login before saving.
  const probe = new ImapProvider(account, { connect });
  try {
    await probe.session();
  } catch (error) {
    if (!/LOGIN|AUTH/i.test(error.message)) throw new Error(`Could not reach ${imap.host}: ${error.message}`);
    const reason = error.message.replace(/^IMAP LOGIN failed:\s*/i, '').replace(/^NO\s*/i, '').trim();
    throw new Error(`The mail server rejected that email and password${reason ? ` ("${reason}")` : ''}. For Gmail, iCloud, Yahoo and Zoho use an app password, not your normal password.`);
  } finally {
    await probe.close();
  }
  const config = loadConfig();
  const result = upsertAccount(config, account);
  saveConfig(config);
  return { status: result.status, inbox: publicAccount(result.account) };
}

// ---------- manage ----------

export async function testInboxes(key, options = {}) {
  const search = createTools(options).find((t) => t.name === 'search_email');
  const config = loadConfig();
  const accounts = key ? [findAccount(config, key)] : config.accounts;
  const results = [];
  for (const account of accounts) {
    const result = await search.handler({ account: account.id, query: '', max_results: 1 });
    results.push(result.errors?.length
      ? { label: account.label, email: account.email, ok: false, error: result.errors[0].error }
      : { label: account.label, email: account.email, ok: true, latest_subject: result.messages[0]?.subject ?? null });
  }
  return results;
}

// onlyTo: optional list of the only addresses Claude may send to from this inbox
// (for example the owner's own address for automatic reports). Empty or null = any.
export function setAllowSend(key, allow, onlyTo) {
  const config = loadConfig();
  const account = findAccount(config, key);
  account.allowSend = Boolean(allow);
  if (onlyTo !== undefined) {
    const list = (Array.isArray(onlyTo) ? onlyTo : String(onlyTo ?? '').split(/[,;\s]+/)).map((a) => a.trim()).filter(Boolean);
    const bad = list.filter((a) => !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(a));
    if (bad.length) throw new Error(`Not an email address: ${bad.join(', ')}`);
    if (list.length) account.sendOnlyTo = list; else delete account.sendOnlyTo;
  }
  saveConfig(config);
  return publicAccount(account);
}

// The daily report: which address receives it, which inbox sends it, and whether
// Claude also shows it in the chat. Saving turns on sending for that inbox and, unless
// lock is false, limits that inbox to sending only to this address.
export function setDailyReport({ sendTo, from, showInChat = true, lock = true } = {}) {
  const config = loadConfig();
  const address = String(sendTo ?? '').trim();
  if (!address) {
    delete config.dailyReport;
    saveConfig(config);
    return { daily_report: null };
  }
  if (!/^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/.test(address)) throw new Error(`Not an email address: ${address}`);
  if (!config.accounts.length) throw new Error('Connect an inbox first; the daily report is sent from one of your inboxes.');
  const account = from ? findAccount(config, from) : config.accounts[0];
  account.allowSend = true;
  if (lock) account.sendOnlyTo = [address];
  else if (account.sendOnlyTo?.length && !account.sendOnlyTo.some((a) => a.toLowerCase() === address.toLowerCase())) account.sendOnlyTo.push(address);
  config.dailyReport = { sendTo: address, fromInbox: account.id, showInChat: showInChat !== false };
  saveConfig(config);
  return { daily_report: publicDailyReport(config), inbox: publicAccount(account) };
}

// One value holding every inbox sign-in (and the daily report setting), for a private
// hosted copy or a scheduled run. It contains passwords: only paste it into a secret.
// Google Drive through a Drive bridge (drive-bridge/DriveBridge.gs, deployed by the owner in
// their own Google account). Checks it works before saving. Empty url removes it.
export async function setDriveBridge(label, { url, key } = {}, { fetchImpl = globalThis.fetch } = {}) {
  const config = loadConfig();
  const account = findAccount(config, label);
  if (!String(url ?? '').trim()) {
    delete account.driveBridge;
    saveConfig(config);
    return { inbox: publicAccount(account), status: 'Drive bridge removed.' };
  }
  const bridge = checkBridge({ url, key });
  const driveEmail = await bridgeOwner(bridge, (...args) => fetchImpl(...args), account.label);
  const fresh = loadConfig();
  const stored = findAccount(fresh, label);
  stored.driveBridge = { ...bridge, ...(driveEmail ? { email: driveEmail } : {}) };
  saveConfig(fresh);
  const other = driveEmail && account.email && driveEmail.toLowerCase() !== account.email.toLowerCase();
  return {
    inbox: publicAccount(stored),
    drive_email: driveEmail,
    status: other
      ? `Connected, but this is the Drive of ${driveEmail}, not ${account.email}. If that's wrong, make the copy while signed in to ${account.email}.`
      : `Google Drive connected${driveEmail ? ` (${driveEmail})` : ''}.`,
  };
}

export function exportInboxes() {
  const config = loadConfig();
  const value = { version: 1, oauthClients: config.oauthClients, accounts: config.accounts, ...(config.dailyReport ? { dailyReport: config.dailyReport } : {}), ...(config.vips?.length ? { vips: config.vips } : {}), ...(config.rules?.length ? { rules: config.rules } : {}), ...(config.snippets?.length ? { snippets: config.snippets } : {}), ...(config.timeZone ? { timeZone: config.timeZone } : {}), ...(config.license ? { license: config.license } : {}) };
  return { value: Buffer.from(JSON.stringify(value)).toString('base64'), inboxes: config.accounts.length };
}

export function renameInbox(key, label) {
  if (!String(label ?? '').trim()) throw new Error('Enter a new label.');
  const config = loadConfig();
  const account = findAccount(config, key);
  account.label = String(label).trim();
  saveConfig(config);
  return publicAccount(account);
}

export function removeInbox(key) {
  const config = loadConfig();
  const account = findAccount(config, key);
  config.accounts = config.accounts.filter((a) => a !== account);
  saveConfig(config);
  return publicAccount(account);
}
