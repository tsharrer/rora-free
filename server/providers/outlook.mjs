// Outlook.com, Hotmail and Microsoft 365 through Microsoft Graph with a per-account OAuth refresh token.
// Microsoft no longer allows password (basic) auth for IMAP on these, so OAuth is the only route.

import { htmlToText } from '../mime.mjs';
import { MS_CALENDAR_SCOPES, outlookEvents } from './calendars.mjs';
import { tokenize } from '../query.mjs';
import { addressList, bareAddress } from '../mime.mjs';

const GRAPH = 'https://graph.microsoft.com/v1.0/me';
export const MS_AUTH_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
export const MS_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
export const MS_SCOPES = ['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send', ...MS_CALENDAR_SCOPES];
const SUMMARY_FIELDS = 'id,conversationId,from,toRecipients,subject,receivedDateTime,bodyPreview,isRead,parentFolderId';

export class OutlookProvider {
  constructor(account, client, { fetchImpl = globalThis.fetch, onTokens } = {}) {
    if (!client?.clientId) throw new Error('Microsoft app is not configured. Run: inbox-hub add-outlook');
    this.account = account;
    this.client = client;
    // Never call fetch as a method: Cloudflare Workers throw "Illegal invocation" when `this` is not the global.
    this.fetch = (...args) => fetchImpl(...args);
    this.onTokens = onTokens;
    this.accessToken = null;
    this.expiresAt = 0;
  }

  async token() {
    if (this.accessToken && Date.now() < this.expiresAt - 60e3) return this.accessToken;
    const response = await this.fetch(MS_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.account.refreshToken,
        client_id: this.client.clientId,
        scope: MS_SCOPES.join(' '),
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const hint = data.error === 'invalid_grant'
        ? ` Sign-in expired or was revoked; reconnect with: inbox-hub add-outlook --label "${this.account.label}"`
        : '';
      throw new Error(`Microsoft token refresh failed (${data.error || response.status}).${hint}`);
    }
    this.accessToken = data.access_token;
    this.expiresAt = Date.now() + (data.expires_in ?? 3600) * 1000;
    // Microsoft rotates refresh tokens; keep the newest one.
    if (data.refresh_token && data.refresh_token !== this.account.refreshToken) {
      this.account.refreshToken = data.refresh_token;
      await this.onTokens?.(this.account);
    }
    return this.accessToken;
  }

  async api(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await this.fetch(path.startsWith('http') ? path : `${GRAPH}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await this.token()}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 202 || response.status === 204) return {};
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Microsoft Graph ${response.status}: ${data.error?.message || 'request failed'}`);
    return data;
  }

  // Translate the shared query syntax: text operators go to $search (KQL),
  // date and read-state operators are applied as filters.
  static translate(query = '', now = new Date()) {
    const search = [];
    const filters = { unread: undefined, since: null, before: null };
    for (const { negate, key, value } of tokenize(query)) {
      const age = String(value).match(/^(\d+)([hdmy])$/i);
      const ageDate = age ? new Date(now.getTime() - Number(age[1]) * { h: 3600e3, d: 86400e3, m: 2592e6, y: 31536e6 }[age[2].toLowerCase()]) : null;
      const dateMatch = String(value).match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
      const date = dateMatch ? new Date(Date.UTC(+dateMatch[1], +dateMatch[2] - 1, +dateMatch[3])) : (/^\d{9,11}$/.test(value) ? new Date(value * 1000) : null);
      if (key === 'is' && /^(unread|read)$/i.test(value)) filters.unread = (value.toLowerCase() === 'unread') !== negate;
      else if (key === 'newer_than' && ageDate) filters.since = ageDate;
      else if (key === 'older_than' && ageDate) filters.before = ageDate;
      else if (key === 'after' && date) filters.since = date;
      else if (key === 'before' && date) filters.before = date;
      else if (key && ['from', 'to', 'cc', 'subject'].includes(key)) search.push(`${negate ? 'NOT ' : ''}${key}:${value.replace(/"/g, '')}`);
      else if (!key) search.push(`${negate ? 'NOT ' : ''}${value.replace(/"/g, '')}`);
    }
    return { search: search.join(' '), filters };
  }

  folderPath(folder) {
    const name = String(folder || 'INBOX').toLowerCase();
    const known = { inbox: 'inbox', sent: 'sentitems', 'sent items': 'sentitems', drafts: 'drafts', archive: 'archive', junk: 'junkemail', spam: 'junkemail', all: null };
    if (name in known) return known[name] ? `/mailFolders/${known[name]}/messages` : '/messages';
    return `/mailFolders/${encodeURIComponent(folder)}/messages`;
  }

  async search({ query = '', maxResults = 10, folder = 'INBOX' }) {
    const { search, filters } = OutlookProvider.translate(query);
    const params = new URLSearchParams({ $select: SUMMARY_FIELDS });
    const clauses = [];
    if (filters.unread !== undefined) clauses.push(`isRead eq ${!filters.unread}`);
    if (filters.since) clauses.push(`receivedDateTime ge ${filters.since.toISOString()}`);
    if (filters.before) clauses.push(`receivedDateTime lt ${filters.before.toISOString()}`);
    const headers = {};
    if (search) {
      // Graph cannot combine $search with $filter/$orderby: search, then filter here.
      params.set('$search', `"${search}"`);
      params.set('$top', String(clauses.length ? Math.min(maxResults * 3, 100) : maxResults));
      headers.ConsistencyLevel = 'eventual';
    } else {
      params.set('$top', String(maxResults));
      params.set('$orderby', 'receivedDateTime desc');
      if (clauses.length) params.set('$filter', clauses.join(' and '));
    }
    const data = await this.api(`${this.folderPath(folder)}?${params}`, { headers });
    let messages = (data.value ?? []).map((m) => summary(m));
    if (search) {
      if (filters.unread !== undefined) messages = messages.filter((m) => m.unread === filters.unread);
      if (filters.since) messages = messages.filter((m) => new Date(m.date) >= filters.since);
      if (filters.before) messages = messages.filter((m) => new Date(m.date) < filters.before);
      messages.sort((a, b) => b.date.localeCompare(a.date));
    }
    return messages.slice(0, maxResults);
  }

  async read({ id }) {
    const m = await this.api(`/messages/${encodeURIComponent(id)}?$select=${SUMMARY_FIELDS},ccRecipients,replyTo,body,internetMessageId,hasAttachments`, {
      headers: { Prefer: 'outlook.body-content-type="text"' },
    });
    let attachments = [];
    if (m.hasAttachments) {
      const list = await this.api(`/messages/${encodeURIComponent(id)}/attachments?$select=name,contentType,size`);
      attachments = (list.value ?? []).map((a) => ({ filename: a.name, mime_type: a.contentType, size: a.size }));
    }
    const body = m.body?.contentType === 'html' ? htmlToText(m.body.content) : (m.body?.content ?? '');
    return {
      ...summary(m),
      cc: recipients(m.ccRecipients),
      reply_to: recipients(m.replyTo),
      body: body.trim(),
      attachments,
      message_id_header: m.internetMessageId ?? '',
    };
  }

  async thread({ id }) {
    const first = await this.api(`/messages/${encodeURIComponent(id)}?$select=conversationId`);
    const params = new URLSearchParams({ $filter: `conversationId eq '${first.conversationId.replace(/'/g, "''")}'`, $select: 'id', $top: '50' });
    const list = await this.api(`/messages?${params}`);
    const messages = await Promise.all((list.value ?? []).map((m) => this.read({ id: m.id })));
    return messages.sort((a, b) => a.date.localeCompare(b.date));
  }

  message(input) {
    return {
      ...(input.subject ? { subject: input.subject } : {}),
      body: input.html ? { contentType: 'HTML', content: String(input.html) } : { contentType: 'Text', content: String(input.body ?? '') },
      ...(input.to ? { toRecipients: toRecipients(input.to) } : {}),
      ...(input.cc ? { ccRecipients: toRecipients(input.cc) } : {}),
      ...(input.bcc ? { bccRecipients: toRecipients(input.bcc) } : {}),
    };
  }

  async draft(input) {
    if (input.replyToId) {
      const draft = await this.api(`/messages/${encodeURIComponent(input.replyToId)}/createReply`, { method: 'POST', body: { comment: String(input.body ?? htmlToText(input.html ?? '')) } });
      const patch = this.message({ ...input, body: undefined, html: undefined });
      delete patch.body;
      if (Object.keys(patch).length) await this.api(`/messages/${draft.id}`, { method: 'PATCH', body: patch });
      return { draft_id: draft.id, thread_id: draft.conversationId, to: input.to || recipients(draft.toRecipients), subject: input.subject || draft.subject };
    }
    if (!input.to) throw new Error('Recipient (to) is required.');
    const draft = await this.api('/messages', { method: 'POST', body: this.message(input) });
    return { draft_id: draft.id, thread_id: draft.conversationId, to: input.to, subject: input.subject };
  }

  async send(input) {
    if (input.replyToId) {
      const message = this.message({ ...input, body: undefined, html: undefined });
      delete message.body;
      await this.api(`/messages/${encodeURIComponent(input.replyToId)}/reply`, {
        method: 'POST',
        body: { comment: String(input.body ?? htmlToText(input.html ?? '')), ...(Object.keys(message).length ? { message } : {}) },
      });
      return { to: input.to || '(original sender)', subject: input.subject || '(reply)' };
    }
    if (!input.to) throw new Error('Recipient (to) is required.');
    await this.api('/sendMail', { method: 'POST', body: { message: this.message(input), saveToSentItems: true } });
    return { to: input.to, subject: input.subject };
  }

  async events(range) {
    return outlookEvents(this, range);
  }

  async close() {}
}

function recipients(list = []) {
  return (Array.isArray(list) ? list : [list])
    .filter(Boolean)
    .map(({ emailAddress: e = {} }) => (e.name && e.name !== e.address ? `${e.name} <${e.address}>` : e.address))
    .join(', ');
}

function toRecipients(value) {
  return addressList(value).map((item) => {
    const address = bareAddress(item);
    const name = item.includes('<') ? item.slice(0, item.indexOf('<')).replace(/"/g, '').trim() : undefined;
    return { emailAddress: { address, ...(name ? { name } : {}) } };
  });
}

function summary(m) {
  return {
    id: m.id,
    thread_id: m.conversationId,
    from: recipients(m.from),
    to: recipients(m.toRecipients),
    subject: m.subject ?? '',
    date: m.receivedDateTime ? new Date(m.receivedDateTime).toISOString() : '',
    snippet: String(m.bodyPreview ?? '').replace(/\s+/g, ' ').slice(0, 200),
    unread: m.isRead === false,
    labels: [],
  };
}
