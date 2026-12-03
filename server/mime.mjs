// Small RFC 5322 / MIME helpers: build outgoing messages and parse raw ones.

import { randomBytes } from 'node:crypto';

// ---------- decoding ----------

export function decodeCharset(bytes, charset = 'utf-8') {
  const name = String(charset || 'utf-8').toLowerCase().replace(/^"|"$/g, '');
  try {
    return new TextDecoder(name === 'us-ascii' || name === 'ascii' ? 'utf-8' : name).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export function decodeQuotedPrintable(text, { header = false } = {}) {
  const source = header ? text.replace(/_/g, ' ') : text.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(source.slice(i + 1, i + 3))) {
      bytes.push(parseInt(source.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      for (const byte of Buffer.from(char, 'utf8')) bytes.push(byte);
    }
  }
  return Buffer.from(bytes);
}

// RFC 2047 encoded words, e.g. =?UTF-8?B?SGk=?=
export function decodeHeaderValue(value = '') {
  return String(value)
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, charset, encoding, data) => {
      const bytes = encoding.toUpperCase() === 'B'
        ? Buffer.from(data, 'base64')
        : decodeQuotedPrintable(data, { header: true });
      return decodeCharset(bytes, charset);
    });
}

export function parseHeaders(text) {
  const headers = {};
  const unfolded = text.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim().toLowerCase();
    const value = decodeHeaderValue(line.slice(index + 1).trim());
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  }
  return headers;
}

function headerParam(value = '', param) {
  const match = String(value).match(new RegExp(`${param}\\*?=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i'));
  if (!match) return undefined;
  const raw = match[1] ?? match[2];
  const extended = raw.match(/^([^']*)'[^']*'(.*)$/);
  if (extended) {
    try { return decodeURIComponent(extended[2]); } catch { return extended[2]; }
  }
  return decodeHeaderValue(raw);
}

function decodeBody(bodyBuffer, encoding = '', charset) {
  const kind = String(encoding).toLowerCase().trim();
  let bytes = bodyBuffer;
  if (kind === 'base64') bytes = Buffer.from(bodyBuffer.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  else if (kind === 'quoted-printable') bytes = decodeQuotedPrintable(bodyBuffer.toString('latin1'));
  return charset === null ? bytes : decodeCharset(bytes, charset);
}

function splitHeaderBody(buffer) {
  const text = buffer.toString('latin1');
  let index = text.indexOf('\r\n\r\n');
  let skip = 4;
  if (index === -1) { index = text.indexOf('\n\n'); skip = 2; }
  if (index === -1) return { headerText: text, body: Buffer.alloc(0) };
  return { headerText: text.slice(0, index), body: buffer.subarray(index + skip) };
}

// Parse a full raw message into headers, text, html and attachment names.
export function parseMessage(raw) {
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'latin1');
  const result = { headers: {}, text: '', html: '', attachments: [] };
  walk(buffer, result, true);
  return result;
}

function walk(buffer, result, top) {
  const { headerText, body } = splitHeaderBody(buffer);
  // Header bytes may be UTF-8 even though not encoded-words; re-decode as UTF-8.
  const headers = parseHeaders(Buffer.from(headerText, 'latin1').toString('utf8'));
  if (top) result.headers = headers;
  const type = (headers['content-type'] || 'text/plain').toLowerCase();
  const disposition = (headers['content-disposition'] || '').toLowerCase();
  const filename = headerParam(headers['content-disposition'], 'filename') || headerParam(headers['content-type'], 'name');

  if (type.startsWith('multipart/')) {
    const boundary = headerParam(headers['content-type'], 'boundary');
    if (!boundary) return;
    for (const part of splitMultipart(body, boundary)) walk(part, result, false);
    return;
  }
  if (type.startsWith('message/rfc822')) {
    result.attachments.push({ filename: filename || 'attached-message.eml', mime_type: 'message/rfc822' });
    return;
  }
  if (disposition.startsWith('attachment') || (filename && !type.startsWith('text/'))) {
    result.attachments.push({ filename: filename || 'attachment', mime_type: type.split(';')[0] });
    return;
  }
  const charset = headerParam(headers['content-type'], 'charset') || 'utf-8';
  if (type.startsWith('text/html')) result.html += decodeBody(body, headers['content-transfer-encoding'], charset);
  else if (type.startsWith('text/')) result.text += decodeBody(body, headers['content-transfer-encoding'], charset);
}

function splitMultipart(body, boundary) {
  const text = body.toString('latin1');
  const delimiter = `--${boundary}`;
  const parts = [];
  let index = text.indexOf(delimiter);
  while (index !== -1) {
    let start = index + delimiter.length;
    if (text.startsWith('--', start)) break;
    start = text.indexOf('\n', start) + 1;
    if (start === 0) break;
    const next = text.indexOf(delimiter, start);
    if (next === -1) {
      // Truncated message (e.g. a partial fetch for a preview): keep what we have.
      parts.push(Buffer.from(text.slice(start), 'latin1'));
      break;
    }
    let end = next;
    if (text[end - 1] === '\n') end -= 1;
    if (text[end - 1] === '\r') end -= 1;
    parts.push(Buffer.from(text.slice(start, end), 'latin1'));
    index = next;
  }
  return parts;
}

export function htmlToText(html = '') {
  return String(html)
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------- encoding ----------

function encodeHeaderWord(value = '') {
  const text = String(value);
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function cleanHeader(value = '') {
  return String(value).replace(/[\r\n]+/g, ' ').trim();
}

export function addressList(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : String(value).split(/[,;]/);
  return list.map((item) => cleanHeader(item)).filter(Boolean);
}

export function bareAddress(address) {
  const match = String(address).match(/<([^>]+)>/);
  return (match ? match[1] : address).trim();
}

export function buildMessage({ from, to, cc, bcc, subject, body, html, inReplyTo, references, includeBcc = false, date = new Date() }) {
  const domain = bareAddress(from || 'inbox-hub@localhost').split('@')[1] || 'localhost';
  const lines = [
    `From: ${cleanHeader(from)}`,
    `To: ${addressList(to).join(', ')}`,
  ];
  if (addressList(cc).length) lines.push(`Cc: ${addressList(cc).join(', ')}`);
  if (includeBcc && addressList(bcc).length) lines.push(`Bcc: ${addressList(bcc).join(', ')}`);
  lines.push(
    `Subject: ${encodeHeaderWord(cleanHeader(subject))}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${domain}>`,
  );
  if (inReplyTo) lines.push(`In-Reply-To: ${cleanHeader(inReplyTo)}`);
  if (references) lines.push(`References: ${cleanHeader(references)}`);
  const b64 = (text) => Buffer.from(String(text ?? '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  if (html) {
    // Plain text first, HTML second: mail apps show the richest part they support.
    const boundary = `ih-${randomBytes(12).toString('hex')}`;
    const plain = body ?? htmlToText(html);
    lines.push('MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${boundary}"`, '');
    return [
      lines.join('\r\n'),
      `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(plain),
      `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(html),
      `--${boundary}--`, '',
    ].join('\r\n');
  }
  lines.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '');
  return `${lines.join('\r\n')}\r\n${b64(body)}\r\n`;
}

export function replySubject(subject = '') {
  return /^re:/i.test(subject.trim()) ? subject : `Re: ${subject}`;
}
