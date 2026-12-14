// Any mailbox that offers IMAP + SMTP with a password or app password
// (Gmail/Workspace app passwords, iCloud, Yahoo, Fastmail, Zoho, cPanel/GoDaddy hosts, ...).

import net from 'node:net';
import tls from 'node:tls';
import { buildMessage, decodeHeaderValue, htmlToText, parseMessage, replySubject } from '../mime.mjs';
import { toImapSearch } from '../query.mjs';
import { unsubscribeLink } from '../chief.mjs';
import { sendSmtp } from './smtp.mjs';
import { caldavEvents } from './caldav.mjs';

const TIMEOUT_MS = 30_000;

export function imapQuote(value) {
  // CR/LF would let a value end the command and start another one.
  return `"${String(value).replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function isLoopback(host) {
  const h = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

export class ImapClient {
  constructor({ host, port = 993, secure = true, user, password, connect }) {
    Object.assign(this, { host, port, secure, user, password });
    this.connectImpl = connect;
    this.buffer = Buffer.alloc(0);
    this.unit = { text: '', literals: [] };
    this.pendingLiteral = 0;
    this.tagCounter = 0;
    this.current = null;
    this.greeting = null;
  }

  async open() {
    // Never send an inbox password unencrypted over the internet. Port 143 is plain text (the
    // hosted socket opens it without TLS too); only a mail bridge on this same computer may use it.
    const plaintext = !this.secure || Number(this.port) === 143;
    if (plaintext && !isLoopback(this.host)) {
      throw new Error(`Refusing to sign in to ${this.host} without encryption. Use the provider's SSL/TLS IMAP port (usually 993).`);
    }
    const options = { host: this.host, port: this.port, servername: this.host };
    this.socket = this.connectImpl ? this.connectImpl(options) : (this.secure ? tls.connect(options) : net.connect(options));
    this.socket.setTimeout?.(TIMEOUT_MS, () => this.socket.destroy(new Error(`IMAP ${this.host} timed out`)));
    try {
      await new Promise((resolve, reject) => {
        this.greeting = { resolve, reject };
        this.socket.on('data', (chunk) => this.onData(chunk));
        this.socket.on('error', (error) => this.fail(error));
        this.socket.on('close', () => this.fail(new Error(`IMAP connection to ${this.host} closed`)));
      });
      await this.command(`LOGIN ${imapQuote(this.user)} ${imapQuote(this.password)}`, { redact: true });
    } catch (error) {
      this.socket.destroy();
      throw error;
    }
  }

  fail(error) {
    if (this.greeting) { this.greeting.reject(error); this.greeting = null; }
    if (this.current) { this.current.reject(error); this.current = null; }
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.pendingLiteral > 0) {
        if (this.buffer.length < this.pendingLiteral) return;
        this.unit.literals.push(this.buffer.subarray(0, this.pendingLiteral));
        this.buffer = this.buffer.subarray(this.pendingLiteral);
        this.pendingLiteral = 0;
        continue;
      }
      const end = this.buffer.indexOf('\r\n');
      if (end === -1) return;
      const line = this.buffer.subarray(0, end).toString('utf8');
      this.buffer = this.buffer.subarray(end + 2);
      this.unit.text += line;
      const literal = line.match(/\{(\d+)\}$/);
      if (literal) {
        this.pendingLiteral = Number(literal[1]);
        if (this.pendingLiteral === 0) this.unit.literals.push(Buffer.alloc(0));
        continue;
      }
      const unit = this.unit;
      this.unit = { text: '', literals: [] };
      this.dispatch(unit);
    }
  }

  dispatch(unit) {
    if (this.greeting) {
      const ok = /^\* (OK|PREAUTH)/i.test(unit.text);
      if (ok) this.greeting.resolve(); else this.greeting.reject(new Error(`IMAP greeting: ${unit.text}`));
      this.greeting = null;
      return;
    }
    const current = this.current;
    if (!current) return;
    if (unit.text.startsWith('+')) { current.onContinue?.(); return; }
    if (unit.text.startsWith(`${current.tag} `)) {
      this.current = null;
      const [, status, rest] = unit.text.match(/^\S+ (\S+) ?(.*)$/) ?? [];
      if (/^OK$/i.test(status)) current.resolve({ untagged: current.untagged, text: rest });
      else current.reject(new Error(`IMAP ${current.label} failed: ${status} ${rest}`.trim()));
      return;
    }
    current.untagged.push(unit);
  }

  command(text, { literal, redact = false } = {}) {
    if (this.current) throw new Error('IMAP command already in progress');
    const tag = `A${(this.tagCounter += 1).toString().padStart(3, '0')}`;
    return new Promise((resolve, reject) => {
      this.current = { tag, untagged: [], resolve, reject, label: redact ? text.split(' ')[0] : text.slice(0, 60) };
      if (literal !== undefined) {
        const bytes = Buffer.from(literal, 'utf8');
        this.current.onContinue = () => this.socket.write(Buffer.concat([bytes, Buffer.from('\r\n')]));
        this.socket.write(`${tag} ${text} {${bytes.length}}\r\n`);
      } else {
        this.socket.write(`${tag} ${text}\r\n`);
      }
    });
  }

  async close() {
    if (!this.socket || this.socket.destroyed) return;
    try { await Promise.race([this.command('LOGOUT'), new Promise((r) => setTimeout(r, 1000))]); } catch { /* ignore */ }
    this.socket.destroy();
  }
}

// Map each BODY[...] literal in a FETCH response to its section name.
function fetchSections(unit) {
  const sections = {};
  const pattern = /(BODY\[[^\]]*\](?:<\d+>)?) \{\d+\}/gi;
  let match;
  let index = 0;
  while ((match = pattern.exec(unit.text))) {
    sections[match[1].toUpperCase().replace(/<\d+>$/, '')] = unit.literals[index];
    index += 1;
  }
  return sections;
}

const READ_LIMIT = 400_000;

function structureFilenames(text) {
  const names = [...String(text).matchAll(/"(?:FILENAME|NAME)" "((?:[^"\\]|\\.)*)"/gi)].map((m) => decodeHeaderValue(m[1].replace(/\\(.)/g, '$1')));
  return [...new Set(names)].filter(Boolean);
}

function fetchMeta(unit) {
  return {
    uid: Number(unit.text.match(/UID (\d+)/i)?.[1]),
    flags: (unit.text.match(/FLAGS \(([^)]*)\)/i)?.[1] ?? '').split(/\s+/).filter(Boolean),
    internalDate: unit.text.match(/INTERNALDATE "([^"]+)"/i)?.[1],
  };
}

function imapDateToIso(value, fallback) {
  // "24-Nov-2026 10:02:03 -0600"
  const match = String(value ?? '').match(/^\s*(\d{1,2})-(\w{3})-(\d{4}) (\d{2}:\d{2}:\d{2}) ([+-]\d{4})/);
  if (match) {
    const date = new Date(`${match[2]} ${match[1]} ${match[3]} ${match[4]} ${match[5].slice(0, 3)}:${match[5].slice(3)}`);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  const parsed = new Date(fallback ?? '');
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function splitId(id) {
  const text = String(id);
  const index = text.lastIndexOf('/');
  if (index === -1 || !/^\d+$/.test(text.slice(index + 1))) throw new Error(`Not an IMAP message id: ${id}`);
  return { folder: text.slice(0, index), uid: Number(text.slice(index + 1)) };
}

function parseListLine(unit) {
  const match = unit.text.match(/^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (.*)$/i);
  if (!match) return null;
  let name = match[2].trim();
  if (/\{\d+\}$/.test(name)) name = unit.literals[0]?.toString('utf8') ?? '';
  else if (name.startsWith('"')) name = name.slice(1, -1).replace(/\\(.)/g, '$1');
  return { attributes: match[1].toLowerCase(), name };
}

export class ImapProvider {
  constructor(account, { connect, fetchImpl } = {}) {
    this.account = account;
    this.connect = connect;
    this.fetchImpl = fetchImpl;
    this.client = null;
  }

  password() {
    if (this.account.passwordEnv) {
      const value = process.env[this.account.passwordEnv];
      if (!value) throw new Error(`Environment variable ${this.account.passwordEnv} is not set for "${this.account.label}".`);
      return value;
    }
    if (!this.account.password) throw new Error(`No password saved for "${this.account.label}".`);
    return this.account.password;
  }

  async session() {
    if (this.client) return this.client;
    const { imap } = this.account;
    const client = new ImapClient({
      host: imap.host,
      port: imap.port ?? 993,
      secure: imap.secure ?? true,
      user: this.account.username || this.account.email,
      password: this.password(),
      connect: this.connect,
    });
    await client.open();
    this.client = client;
    return client;
  }

  async specialFolder(kind, fallback) {
    const client = await this.session();
    const { untagged } = await client.command('LIST "" "*"');
    const folders = untagged.map(parseListLine).filter(Boolean);
    const special = folders.find((f) => f.attributes.includes(`\\${kind.toLowerCase()}`));
    if (special) return special.name;
    const named = folders.find((f) => f.name.toLowerCase().endsWith(fallback.toLowerCase()));
    return named?.name ?? fallback;
  }

  async search({ query = '', maxResults = 10, folder = 'INBOX' }) {
    const client = await this.session();
    const { criteria, since, before, unsupported } = toImapSearch(query);
    await client.command(`EXAMINE ${imapQuote(folder)}`);
    const text = criteria.join(' ');
    // eslint-disable-next-line no-control-regex
    const charset = /[^\x00-\x7f]/.test(text) ? 'CHARSET UTF-8 ' : '';
    const { untagged } = await client.command(`UID SEARCH ${charset}${text}`);
    const uids = untagged
      .filter((u) => /^\* SEARCH/i.test(u.text))
      .flatMap((u) => u.text.replace(/^\* SEARCH/i, '').trim().split(/\s+/).filter(Boolean).map(Number))
      .sort((a, b) => b - a);
    // Fetch a few extra when we must trim by exact time.
    const take = uids.slice(0, since || before ? maxResults * 3 : maxResults);
    if (!take.length) return unsupported.length ? Object.assign([], { unsupported }) : [];
    const fields = 'BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE LIST-UNSUBSCRIBE CONTENT-TYPE CONTENT-TRANSFER-ENCODING)]';
    const response = await client.command(`UID FETCH ${take.join(',')} (UID FLAGS INTERNALDATE ${fields} BODY.PEEK[TEXT]<0.3000>)`);
    let results = response.untagged.filter((u) => /^\* \d+ FETCH/i.test(u.text)).map((unit) => {
      const meta = fetchMeta(unit);
      const sections = fetchSections(unit);
      const headerKey = Object.keys(sections).find((k) => k.startsWith('BODY[HEADER'));
      const headerBytes = sections[headerKey] ?? Buffer.alloc(0);
      const preview = parseMessage(Buffer.concat([headerBytes, Buffer.from('\r\n'), sections['BODY[TEXT]'] ?? Buffer.alloc(0)]));
      const snippet = (preview.text || htmlToText(preview.html)).replace(/\s+/g, ' ').trim().slice(0, 200);
      return {
        id: `${folder}/${meta.uid}`,
        thread_id: null,
        from: preview.headers.from ?? '',
        to: preview.headers.to ?? '',
        subject: preview.headers.subject ?? '',
        date: imapDateToIso(meta.internalDate, preview.headers.date),
        snippet,
        unread: !meta.flags.some((f) => f.toLowerCase() === '\\seen'),
        labels: [folder],
        ...(unsubscribeLink(preview.headers['list-unsubscribe']) ? { unsubscribe: unsubscribeLink(preview.headers['list-unsubscribe']) } : {}),
      };
    });
    if (since) results = results.filter((r) => !r.date || new Date(r.date) >= since);
    if (before) results = results.filter((r) => !r.date || new Date(r.date) < before);
    results.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    results = results.slice(0, maxResults);
    if (unsupported.length) results.unsupported = unsupported;
    return results;
  }

  async fetchRaw(id) {
    const { folder, uid } = splitId(id);
    const client = await this.session();
    await client.command(`EXAMINE ${imapQuote(folder)}`);
    // Only the first READ_LIMIT bytes: the text comes first, and a 15 MB attachment would
    // otherwise cost a hosted copy far more CPU than Cloudflare's free plan allows.
    const { untagged } = await client.command(`UID FETCH ${uid} (UID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[]<0.${READ_LIMIT}>)`);
    const unit = untagged.find((u) => /^\* \d+ FETCH/i.test(u.text));
    if (!unit) throw new Error(`Message ${id} was not found (it may have been moved or deleted).`);
    const raw = fetchSections(unit)['BODY[]'] ?? Buffer.alloc(0);
    const size = Number(unit.text.match(/RFC822\.SIZE (\d+)/i)?.[1]) || raw.length;
    return { unit, raw, folder, uid, truncated: size > raw.length, size };
  }

  async read({ id }) {
    const { unit, raw, folder, uid, truncated, size } = await this.fetchRaw(id);
    const meta = fetchMeta(unit);
    const message = parseMessage(raw);
    if (truncated) {
      // Attachment names from the structure, since their bytes were not downloaded.
      const known = new Set(message.attachments.map((a) => a.filename));
      for (const name of structureFilenames(unit.text)) {
        if (!known.has(name)) { message.attachments.push({ filename: name }); known.add(name); }
      }
    }
    const h = message.headers;
    return {
      id: `${folder}/${uid}`,
      thread_id: null,
      from: h.from ?? '',
      to: h.to ?? '',
      cc: h.cc ?? '',
      reply_to: h['reply-to'] ?? '',
      subject: h.subject ?? '',
      date: imapDateToIso(meta.internalDate, h.date),
      unread: !meta.flags.some((f) => f.toLowerCase() === '\\seen'),
      body: message.text.trim() || htmlToText(message.html),
      attachments: message.attachments,
      ...(truncated ? { note: `Large message (${Math.round(size / 1024)} KB): only the start was downloaded; attachments are listed by name.` } : {}),
      message_id_header: h['message-id'] ?? '',
    };
  }

  async thread({ id }) {
    // IMAP has no portable thread id: gather messages in the same folder with the same base subject.
    const root = await this.read({ id });
    const base = root.subject.replace(/^((re|fwd?|aw|sv):\s*)+/i, '').trim();
    const { folder } = splitId(id);
    const hits = base ? await this.search({ query: `subject:"${base.replace(/"/g, '')}"`, maxResults: 20, folder }) : [];
    const ids = [...new Set([id, ...hits.map((h) => h.id)])];
    const messages = [];
    for (const messageId of ids) messages.push(await this.read({ id: messageId }));
    return messages.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }

  async compose(input) {
    let subject = input.subject;
    let to = input.to;
    let inReplyTo;
    let references;
    if (input.replyToId) {
      const { raw } = await this.fetchRaw(input.replyToId);
      const h = parseMessage(raw).headers;
      inReplyTo = h['message-id'];
      references = [h.references, h['message-id']].filter(Boolean).join(' ');
      subject = subject || replySubject(h.subject ?? '');
      to = to || h['reply-to'] || h.from;
    }
    if (!to) throw new Error('Recipient (to) is required.');
    const from = this.account.displayName ? `${this.account.displayName} <${this.account.email}>` : this.account.email;
    return { from, to, subject, inReplyTo, references };
  }

  async draft(input) {
    const headers = await this.compose(input);
    const raw = buildMessage({ ...headers, cc: input.cc, bcc: input.bcc, body: input.body, html: input.html, includeBcc: true });
    const folder = await this.specialFolder('Drafts', 'Drafts');
    const client = await this.session();
    await client.command(`APPEND ${imapQuote(folder)} (\\Draft \\Seen)`, { literal: raw });
    return { folder, to: headers.to, subject: headers.subject };
  }

  async send(input) {
    const headers = await this.compose(input);
    const raw = buildMessage({ ...headers, cc: input.cc, bcc: input.bcc, body: input.body, html: input.html });
    const { smtp } = this.account;
    await sendSmtp({
      host: smtp.host,
      port: smtp.port ?? 465,
      secure: smtp.secure ?? (smtp.port ?? 465) === 465,
      user: this.account.username || this.account.email,
      password: this.password(),
      from: this.account.email,
      recipients: [input.to || headers.to, input.cc, input.bcc],
      raw,
      connect: this.connect,
    });
    let savedTo = null;
    // Gmail saves SMTP sends to Sent by itself; most other hosts do not.
    if (this.account.saveSent !== false && !/gmail|googlemail/i.test(smtp.host)) {
      try {
        savedTo = await this.specialFolder('Sent', 'Sent');
        const client = await this.session();
        await client.command(`APPEND ${imapQuote(savedTo)} (\\Seen)`, { literal: raw });
      } catch { savedTo = null; }
    }
    return { to: headers.to, subject: headers.subject, saved_to: savedTo };
  }

  async events({ from, to }) {
    return caldavEvents(this.account, this.password(), { from, to, fetchImpl: this.fetchImpl });
  }

  async close() {
    const client = this.client;
    this.client = null;
    await client?.close();
  }
}
