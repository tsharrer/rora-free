// Local setup page: a small web app on 127.0.0.1 where a person connects and manages
// inboxes with step-by-step instructions. Passwords typed here go straight to this
// computer, never through the Claude chat.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { configPath } from './config.mjs';
import { DRIVE_BRIDGE_TEMPLATE } from './branding.mjs';
import {
  connectGmail, connectImap, connectOutlook, openBrowser, removeInbox, renameInbox,
  saveGoogleClient, saveMicrosoftClient, setAllowSend, setDriveBridge, setDailyReport, setupStatus, testInboxes, exportInboxes, setVips, setRules, setSnippet, setTimeZone,
} from './setup-core.mjs';
import { checkNow, installDesktopUpdate, setLicense, updateStatus } from './update-install.mjs';

const SETUP_PAGE = readFileSync(new URL('./setup-page.html', import.meta.url), 'utf8');
// The Drive bridge script the owner pastes into Apps Script (or copies from the template).
// The free edition ships without it (Drive is in the full version only).
const optionalFile = (path) => { try { return readFileSync(new URL(path, import.meta.url), 'utf8'); } catch { return null; } };
const DRIVE_BRIDGE_CODE = optionalFile('../drive-bridge/DriveBridge.gs');
const DRIVE_BRIDGE_MANIFEST = optionalFile('../drive-bridge/appsscript.json');

const MAX_BODY = 256 * 1024;

export function startSetupServer({ port = 0, open = true, idleMinutes = 30, core = {} } = {}) {
  const token = randomBytes(18).toString('base64url');
  const jobs = new Map();
  const actions = {
    connectGmail, connectImap, connectOutlook, removeInbox, renameInbox,
    saveGoogleClient, saveMicrosoftClient, setAllowSend, setDriveBridge, setDailyReport, setupStatus, testInboxes, exportInboxes, setVips, setRules, setSnippet, setTimeZone,
    updateStatus, setLicense, checkUpdate: checkNow, installUpdate: () => installDesktopUpdate({ open: openBrowser }), ...core,
  };
  let idleTimer;
  let server;

  const bump = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => server.close(), idleMinutes * 60e3);
    idleTimer.unref?.();
  };

  // Long sign-ins run as jobs the page polls; the first step reports the sign-in link.
  function startJob(run) {
    const id = randomBytes(8).toString('hex');
    const job = { status: 'starting', authUrl: null, result: null, error: null };
    jobs.set(id, job);
    return new Promise((resolve) => {
      run((url) => { job.status = 'waiting'; job.authUrl = url; resolve({ job: id, auth_url: url }); })
        .then((result) => { job.status = 'done'; job.result = result; resolve({ job: id, ...result }); })
        .catch((error) => { job.status = 'error'; job.error = error.message; resolve({ job: id, error: error.message }); });
    });
  }

  const routes = {
    'GET /api/status': () => ({ ...actions.setupStatus(), updates: actions.updateStatus(), config_file: configPath() }),
    'POST /api/license': (body) => actions.setLicense(body.license ?? ''),
    'POST /api/update/check': () => actions.checkUpdate(),
    'POST /api/update/install': () => actions.installUpdate(),
    'POST /api/imap': (body) => actions.connectImap({
      label: body.label, email: body.email, password: body.password, preset: body.preset || undefined,
      username: body.username || undefined, displayName: body.displayName || undefined,
      imapHost: body.imapHost || undefined, imapPort: body.imapPort || undefined,
      smtpHost: body.smtpHost || undefined, smtpPort: body.smtpPort || undefined,
    }),
    'POST /api/google/client': (body) => { actions.saveGoogleClient(body.json); return { ok: true }; },
    'POST /api/microsoft/client': (body) => { actions.saveMicrosoftClient(body.clientId); return { ok: true }; },
    'POST /api/google/start': (body) => startJob((onUrl) => actions.connectGmail({ label: body.label, email: body.email, displayName: body.displayName, onUrl })),
    'POST /api/outlook/start': (body) => startJob((onUrl) => actions.connectOutlook({ label: body.label, email: body.email, displayName: body.displayName, onUrl })),
    'POST /api/job': (body) => {
      const job = jobs.get(body.job);
      if (!job) throw new Error('That sign-in expired. Start again.');
      return job;
    },
    'POST /api/test': async (body) => ({ results: await actions.testInboxes(body.label || undefined) }),
    'POST /api/send': (body) => actions.setAllowSend(body.label, body.allow, body.onlyTo),
    'POST /api/drive-bridge': (body) => actions.setDriveBridge(body.label, { url: body.url, key: body.key }),
    'GET /api/drive-bridge/code': () => ({ code: DRIVE_BRIDGE_CODE, manifest: DRIVE_BRIDGE_MANIFEST, template: DRIVE_BRIDGE_TEMPLATE }),
    'POST /api/report': (body) => actions.setDailyReport({ sendTo: body.sendTo, from: body.from, showInChat: body.showInChat, lock: body.lock }),
    'POST /api/export': () => actions.exportInboxes(),
    'POST /api/vips': (body) => actions.setVips(body.vips ?? []),
    'POST /api/rules': (body) => actions.setRules(body.rules ?? []),
    'POST /api/timezone': (body) => actions.setTimeZone(body.timeZone),
    'POST /api/snippet': (body) => actions.setSnippet({ name: body.name, text: body.text }),
    'POST /api/rename': (body) => actions.renameInbox(body.label, body.newLabel),
    'POST /api/remove': (body) => actions.removeInbox(body.label),
  };

  server = createServer(async (req, res) => {
    const send = (status, payload, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    };
    // Only this computer, only by the exact address we printed (blocks DNS rebinding).
    const { port: boundPort } = server.address();
    if (req.headers.host !== `127.0.0.1:${boundPort}`) { send(403, { error: 'Forbidden' }); return; }
    const url = new URL(req.url, `http://127.0.0.1:${boundPort}`);
    bump();

    if (req.method === 'GET' && url.pathname === '/') {
      if (url.searchParams.get('t') !== token) {
        send(403, '<!doctype html><meta charset="utf-8"><title>Rora</title><p style="font-family:system-ui;margin:3rem">This setup link has expired. Ask Claude to "open Rora setup" again.</p>', 'text/html; charset=utf-8');
        return;
      }
      send(200, SETUP_PAGE, 'text/html; charset=utf-8');
      return;
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) { send(404, { error: 'Not found' }); return; }
    if (req.headers['x-inbox-hub-token'] !== token) { send(403, { error: 'Forbidden' }); return; }
    let body = {};
    if (req.method === 'POST') {
      if (!String(req.headers['content-type']).startsWith('application/json')) { send(415, { error: 'JSON only' }); return; }
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BODY) { send(413, { error: 'Too large' }); return; }
      }
      try { body = JSON.parse(raw || '{}'); } catch { send(400, { error: 'Bad JSON' }); return; }
    }
    try {
      send(200, await route(body));
    } catch (error) {
      send(400, { error: error.message });
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}/?t=${token}`;
      bump();
      if (open) openBrowser(url);
      resolve({
        url,
        token,
        server,
        closed: new Promise((done) => server.on('close', done)),
        close: () => new Promise((done) => { clearTimeout(idleTimer); server.close(() => done()); server.closeAllConnections?.(); }),
      });
    });
  });
}

// One setup page per process, reused if Claude asks again.
let current = null;
export async function ensureSetupServer(options) {
  if (current?.server.listening) return current;
  current = await startSetupServer(options);
  return current;
}
