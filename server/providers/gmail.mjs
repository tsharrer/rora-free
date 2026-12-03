// Gmail / Google Workspace through the Gmail REST API with a per-account OAuth refresh token.
import { buildMessage, htmlToText, replySubject } from '../mime.mjs';
import { unsubscribeLink } from '../chief.mjs';
import { DriveClient, GOOGLE_DRIVE_SCOPES } from './drive.mjs';
import { GOOGLE_CALENDAR_SCOPES, googleEvents } from './calendars.mjs';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const BATCH_URL = 'https://gmail.googleapis.com/batch/gmail/v1';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  ...GOOGLE_CALENDAR_SCOPES,
  ...GOOGLE_DRIVE_SCOPES,
];

export class GmailProvider {
  constructor(account, client, { fetchImpl = globalThis.fetch } = {}) {
    if (!client?.clientId) throw new Error('Google OAuth client is not configured. Run: inbox-hub add-gmail');
    this.account = account;
    this.client = client;
    // Never call fetch as a method: Cloudflare Workers throw "Illegal invocation" when `this` is not the global.
    this.fetch = (...args) => fetchImpl(...args);
    this.accessToken = null;
    this.expiresAt = 0;
  }

  async token() {
    if (this.accessToken && Date.now() < this.expiresAt - 60e3) return this.accessToken;
    const response = await this.fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.account.refreshToken,
        client_id: this.client.clientId,
        ...(this.client.clientSecret ? { client_secret: this.client.clientSecret } : {}),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const hint = data.error === 'invalid_grant'
        ? ` Sign-in expired or was revoked; reconnect with: inbox-hub add-gmail --label "${this.account.label}"`
        : '';
      throw new Error(`Google token refresh failed (${data.error || response.status}).${hint}`);
    }
    this.accessToken = data.access_token;
    this.expiresAt = Date.now() + (data.expires_in ?? 3600) * 1000;
    return this.accessToken;
  }

  async api(path, { method = 'GET', body } = {}) {
    const response = await this.fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await this.token()}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Gmail API ${response.status}: ${data.error?.message || 'request failed'}`);
    return data;
  }

  // Several GETs in one HTTP request (Gmail batch API). A hosted copy on Cloudflare's free
  // plan may make only 50 outgoing requests per call, so 25 messages must not cost 25 requests.
  // Falls back to one request each if the batch endpoint fails.
  async getMany(paths) {
    if (paths.length < 3) return Promise.all(paths.map((p) => this.api(p)));
    try {
      const boundary = `ih-batch-${Math.random().toString(36).slice(2)}`;
      const body = `${paths.map((p, i) => `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <item${i}>\r\n\r\nGET /gmail/v1/users/me${p}\r\n\r\n`).join('')}--${boundary}--`;
      const response = await this.fetch(BATCH_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${await this.token()}`, 'content-type': `multipart/mixed; boundary=${boundary}` },
        body,
      });
      const type = response.headers?.get?.('content-type') ?? '';
      const replyBoundary = type.match(/boundary="?([^";]+)"?/i)?.[1];
      if (!response.ok || !replyBoundary) throw new Error('batch unavailable');
      const results = parseBatch(await response.text(), replyBoundary);
      return paths.map((p, i) => {
        const r = results.get(`item${i}`);
        if (!r) throw new Error('batch reply incomplete');
        if (r.status >= 400) throw new Error(`Gmail API ${r.status}: ${r.body?.error?.message || 'request failed'}`);
        return r.body;
      });
    } catch (error) {
      if (/^Gmail API \d/.test(error.message)) throw error;
      return Promise.all(paths.map((p) => this.api(p)));
    }
  }

  async search({ query = '', maxResults = 10 }) {
    const params = new URLSearchParams({ maxResults: String(maxResults) });
    if (query) params.set('q', query);
    const list = await this.api(`/messages?${params}`);
    const ids = (list.messages ?? []).map((m) => m.id);
    const headers = ['From', 'To', 'Subject', 'Date', 'List-Unsubscribe'].map((h) => `metadataHeaders=${h}`).join('&');
    const messages = await this.getMany(ids.map((id) => `/messages/${id}?format=metadata&${headers}`));
    return messages.map((message) => {
      const h = headerMap(message.payload?.headers);
      return {
        id: message.id,
        thread_id: message.threadId,
        from: h.from ?? '',
        to: h.to ?? '',
        subject: h.subject ?? '',
        date: new Date(Number(message.internalDate)).toISOString(),
        snippet: decodeEntities(message.snippet ?? ''),
        unread: (message.labelIds ?? []).includes('UNREAD'),
        labels: (message.labelIds ?? []).filter((l) => !l.startsWith('CATEGORY_') && l !== 'UNREAD'),
        ...(unsubscribeLink(h['list-unsubscribe']) ? { unsubscribe: unsubscribeLink(h['list-unsubscribe']) } : {}),
        ...((message.labelIds ?? []).some((l) => l === 'CATEGORY_PROMOTIONS' || l === 'CATEGORY_UPDATES') ? { bulk: true } : {}),
      };
    });
  }

  async read({ id }) {
    const message = await this.api(`/messages/${encodeURIComponent(id)}?format=full`);
    const h = headerMap(message.payload?.headers);
    const parts = { text: '', html: '', attachments: [] };
    collectParts(message.payload, parts);
    return {
      id: message.id,
      thread_id: message.threadId,
      from: h.from ?? '',
      to: h.to ?? '',
      cc: h.cc ?? '',
      reply_to: h['reply-to'] ?? '',
      subject: h.subject ?? '',
      date: new Date(Number(message.internalDate)).toISOString(),
      unread: (message.labelIds ?? []).includes('UNREAD'),
      body: parts.text.trim() || htmlToText(parts.html),
      attachments: parts.attachments,
      message_id_header: h['message-id'] ?? '',
    };
  }

  async thread({ id }) {
    const message = await this.api(`/messages/${encodeURIComponent(id)}?format=minimal`);
    const thread = await this.api(`/threads/${message.threadId}?format=minimal`);
    const messages = await Promise.all((thread.messages ?? []).map((m) => this.read({ id: m.id })));
    return messages.sort((a, b) => a.date.localeCompare(b.date));
  }

  async compose(input) {
    let threadId;
    let inReplyTo;
    let references;
    let subject = input.subject;
    let to = input.to;
    if (input.replyToId) {
      const original = await this.api(`/messages/${encodeURIComponent(input.replyToId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Reply-To`);
      const h = headerMap(original.payload?.headers);
      threadId = original.threadId;
      inReplyTo = h['message-id'];
      references = [h.references, h['message-id']].filter(Boolean).join(' ');
      subject = subject || replySubject(h.subject ?? '');
      to = to || h['reply-to'] || h.from;
    }
    if (!to) throw new Error('Recipient (to) is required.');
    const from = this.account.displayName ? `${this.account.displayName} <${this.account.email}>` : this.account.email;
    const raw = buildMessage({ from, to, cc: input.cc, bcc: input.bcc, subject, body: input.body, html: input.html, inReplyTo, references, includeBcc: true });
    return { raw: Buffer.from(raw, 'utf8').toString('base64url'), threadId, to, subject };
  }

  async draft(input) {
    const { raw, threadId, to, subject } = await this.compose(input);
    const draft = await this.api('/drafts', { method: 'POST', body: { message: { raw, ...(threadId ? { threadId } : {}) } } });
    return { draft_id: draft.id, message_id: draft.message?.id, thread_id: draft.message?.threadId, to, subject };
  }

  async send(input) {
    const { raw, threadId, to, subject } = await this.compose(input);
    const sent = await this.api('/messages/send', { method: 'POST', body: { raw, ...(threadId ? { threadId } : {}) } });
    return { message_id: sent.id, thread_id: sent.threadId, to, subject };
  }

  async events(range) {
    return googleEvents(this, range);
  }

  drive() {
    this.driveClient ??= new DriveClient({ token: () => this.token(), fetch: this.fetch, label: this.account.label });
    return this.driveClient;
  }

  async close() {}
}

// Parses a Gmail batch reply into Content-ID -> { status, body }.
export function parseBatch(text, boundary) {
  const out = new Map();
  for (const part of text.split(`--${boundary}`)) {
    const id = part.match(/Content-ID:\s*<?response-([^>\s]+)>?/i)?.[1];
    const status = Number(part.match(/HTTP\/1\.1 (\d{3})/)?.[1]);
    if (!id || !status) continue;
    const start = part.indexOf('{');
    let body = {};
    if (start !== -1) { try { body = JSON.parse(part.slice(start, part.lastIndexOf('}') + 1)); } catch { body = {}; } }
    out.set(id, { status, body });
  }
  return out;
}

function headerMap(headers = []) {
  return Object.fromEntries(headers.map(({ name, value }) => [name.toLowerCase(), value]));
}

function collectParts(part, parts) {
  if (!part) return;
  const type = (part.mimeType || '').toLowerCase();
  if (part.filename) {
    parts.attachments.push({ filename: part.filename, mime_type: type, size: part.body?.size ?? 0 });
  } else if (part.body?.data && type === 'text/plain') {
    parts.text += Buffer.from(part.body.data, 'base64url').toString('utf8');
  } else if (part.body?.data && type === 'text/html') {
    parts.html += Buffer.from(part.body.data, 'base64url').toString('utf8');
  }
  for (const child of part.parts ?? []) collectParts(child, parts);
}

function decodeEntities(text) {
  return htmlToText(text);
}
