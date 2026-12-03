// Minimal SMTP submission client: implicit TLS (465) or STARTTLS (587), AUTH PLAIN/LOGIN.

import net from 'node:net';
import tls from 'node:tls';
import { addressList, bareAddress } from '../mime.mjs';

const TIMEOUT_MS = 30_000;

class SmtpConnection {
  constructor(socket, host) {
    this.host = host;
    this.attach(socket);
  }

  attach(socket) {
    this.socket = socket;
    this.buffer = '';
    this.lines = [];
    this.waiter = null;
    socket.setTimeout?.(TIMEOUT_MS, () => socket.destroy(new Error(`SMTP ${this.host} timed out`)));
    socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let index;
      while ((index = this.buffer.indexOf('\r\n')) !== -1) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 2);
        this.lines.push(line);
        if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
          const reply = { code: Number(line.slice(0, 3)), lines: this.lines };
          this.lines = [];
          const waiter = this.waiter;
          this.waiter = null;
          waiter?.resolve(reply);
        }
      }
    });
    socket.on('error', (error) => { this.waiter?.reject(error); this.waiter = null; });
  }

  read() {
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }

  async send(line, expect) {
    const reply = this.read();
    if (line !== null) this.socket.write(`${line}\r\n`);
    const result = await reply;
    const ok = Array.isArray(expect) ? expect.includes(result.code) : result.code === expect;
    if (!ok) {
      const shown = line && /^AUTH|^[A-Za-z0-9+/=]{12,}$/.test(line) ? '(credentials)' : (line ?? 'greeting');
      throw new Error(`SMTP ${shown} -> ${result.lines.join(' ')}`);
    }
    return result;
  }
}

export async function sendSmtp({ host, port = 465, secure = port === 465, user, password, from, recipients, raw, connect }) {
  const options = { host, port, servername: host };
  const open = (opts, useTls) => (connect ? connect(opts) : (useTls ? tls.connect(opts) : net.connect(opts)));
  const conn = new SmtpConnection(open(options, secure), host);
  const helo = 'inbox-hub.local';
  try {
    await conn.send(null, 220);
    let ehlo = await conn.send(`EHLO ${helo}`, 250);
    if (!secure) {
      if (!ehlo.lines.some((l) => /STARTTLS/i.test(l))) throw new Error('SMTP server does not offer STARTTLS; refusing to send a password in plain text.');
      await conn.send('STARTTLS', 220);
      const upgraded = connect ? connect({ ...options, socket: conn.socket, upgrade: true }) : tls.connect({ socket: conn.socket, servername: host });
      if (!connect) await new Promise((resolve, reject) => { upgraded.once('secureConnect', resolve); upgraded.once('error', reject); });
      conn.attach(upgraded);
      ehlo = await conn.send(`EHLO ${helo}`, 250);
    }
    const auth = ehlo.lines.join(' ').toUpperCase();
    if (auth.includes('PLAIN') || !auth.includes('LOGIN')) {
      await conn.send(`AUTH PLAIN ${Buffer.from(`\0${user}\0${password}`).toString('base64')}`, 235);
    } else {
      await conn.send('AUTH LOGIN', 334);
      await conn.send(Buffer.from(user).toString('base64'), 334);
      await conn.send(Buffer.from(password).toString('base64'), 235);
    }
    await conn.send(`MAIL FROM:<${bareAddress(from)}>`, 250);
    const rcpts = recipients.flatMap((r) => addressList(r)).map(bareAddress);
    if (!rcpts.length) throw new Error('No recipients.');
    for (const rcpt of [...new Set(rcpts)]) await conn.send(`RCPT TO:<${rcpt}>`, [250, 251]);
    await conn.send('DATA', 354);
    const body = raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    await conn.send(`${body.replace(/\r\n$/, '')}\r\n.`, 250);
    await conn.send('QUIT', [221, 250]).catch(() => {});
  } finally {
    conn.socket.destroy();
  }
}
