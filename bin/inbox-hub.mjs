#!/usr/bin/env node
// Rora setup. With no arguments it opens the setup page in the browser;
// the commands below are for people who prefer a terminal.

import { readFileSync, realpathSync } from 'node:fs';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { configPath, findAccount, loadConfig, publicAccount } from '../server/config.mjs';
import {
  IMAP_PRESETS, connectGmail, connectImap, connectOutlook, openBrowser, removeInbox, renameInbox,
  saveGoogleClient, saveMicrosoftClient, setAllowSend, setDailyReport, setTimeZone, setVips, testInboxes,
} from '../server/setup-core.mjs';

const HELP = `Rora: connect several email inboxes to Claude.

  inbox-hub                Open the setup page in your browser (easiest).

Terminal commands:
  add-gmail --label "Shop" [--email you@shop.com] [--client-file client_secret.json]
  add-outlook --label "Shop" [--email you@shop.com] [--client-id APP_ID]
  add-imap --label "Shop" --email you@shop.com [--preset ${Object.keys(IMAP_PRESETS).join('|')}]
           [--imap-host H --imap-port 993 --smtp-host H --smtp-port 465] [--username U] [--password-env VAR]
  list                     Show connected inboxes.
  test [label]             Check that each inbox (or one) can be read.
  allow-send <label> [--only a@x.com,b@y.com]
                           Let Claude send (after your approval) from this inbox, optionally only to these addresses.
  block-send <label>       Back to drafts only (the default).
  daily-report <you@x.com> [--from <label>] [--no-chat] [--no-lock]
                           Where your daily report goes: emailed to this address from
                           that inbox (locked to send only there unless --no-lock), and
                           also shown in Claude unless --no-chat. "" turns it off.
  vips [a@x.com @client.com ...]
                           Set the people (or whole domains) whose email always matters.
                           No arguments shows the list; "" clears it.
  timezone [America/Chicago]
                           The time zone calendar times are shown in (set automatically
                           by the setup page). No argument shows it; "" clears it.
  rename <label> <new>     Change an inbox label.
  remove <label>           Disconnect an inbox and forget its credentials.
  export [label ...]       Print a secret value for INBOX_HUB_ACCOUNTS (cloud/scheduled runs).
  where                    Print the config file path.
  local-command [--json]   Print the command that starts Rora on this computer, to paste
                           into another AI app's local connector (for example the Perplexity
                           Mac app). --json prints a command/args block instead.

Updates (needs your license key, from your receipt):
  license <IHUB-XXXX-...>  Save your license key ("" removes it).
  update                   Check for a new version; download it and open it in Claude to install.
  update --check           Only check.
  update --cloud [--from <folder>] [--into <folder>] [--yes]
                           Rora Cloud on your own Cloudflare: download the new version into a
                           new folder, keep your settings from --from (default: this folder), and
                           redeploy with wrangler. Your secrets stay in Cloudflare.

Common option: --display-name "Name" sets the From name on drafts and sends.
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i += 1; }
    } else positional.push(arg);
  }
  return { positional, flags };
}

// Windows terminals (cmd, PowerShell) don't expand "~" in arguments, so do it here.
export function expandHome(path) {
  if (typeof path !== 'string') return path;
  return /^~(?=$|[\\/])/.test(path) ? join(homedir(), path.slice(1)) : path;
}

function ask(question, { hidden = false } = {}) {
  if (!hidden || !stdin.isTTY) {
    const rl = createInterface({ input: stdin, output: stdout });
    return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); }));
  }
  return new Promise((resolve) => {
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const onData = (chunk) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stdout.write('\n');
          resolve(value); return;
        }
        if (char === '\u0003') process.exit(130);
        if (char === '\u007f') value = value.slice(0, -1); else value += char;
      }
    };
    stdin.on('data', onData);
  });
}

// The command another app runs to start this copy of the Rora server (stdio).
// Uses the full path to this Node, because apps often start helpers without the user's PATH.
export function localServerConfig({ node = process.execPath, server = fileURLToPath(new URL('../server/index.mjs', import.meta.url)) } = {}) {
  return { command: node, args: [server] };
}

export function localCommand(options) {
  const { command, args } = localServerConfig(options);
  const quote = (part) => (/^[\w@%+=:,./\\-]+$/.test(part) ? part : `"${part.replace(/(["$`])/g, '\\$1')}"`);
  return [command, ...args].map(quote).join(' ');
}

const showUrl = (what) => (url) => {
  stdout.write(`\nOpening ${what}. If no browser opens, visit:\n\n${url}\n\nWaiting for you to approve...\n`);
  openBrowser(url);
};

function connected(result) {
  const { inbox } = result;
  stdout.write(`${result.status === 'added' ? 'Connected' : 'Updated'} "${inbox.label}" (${inbox.email}). Drafts only; run: inbox-hub allow-send "${inbox.label}" to allow sending.\n`);
}

export async function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv);
  const [command, ...rest] = positional;
  switch (command) {
    case undefined:
    case 'setup': {
      const { startSetupServer } = await import('../server/setup-ui.mjs');
      const setup = await startSetupServer({ open: !flags['no-open'] });
      stdout.write(`Rora setup is open in your browser. If not, visit:\n\n${setup.url}\n\nPress Ctrl+C here when you're done.\n`);
      await setup.closed;
      return undefined;
    }
    case 'add-gmail': {
      if (flags['client-file']) saveGoogleClient(readFileSync(expandHome(flags['client-file']), 'utf8'));
      if (flags['client-id']) saveGoogleClient({ client_id: flags['client-id'], client_secret: flags['client-secret'] });
      const label = flags.label || await ask('Label for this inbox (e.g. "My Shop"): ');
      return connected(await connectGmail({ label, email: flags.email, displayName: flags['display-name'], onUrl: showUrl(`Google sign-in for "${label}"`) }));
    }
    case 'add-outlook': {
      if (flags['client-id']) saveMicrosoftClient(flags['client-id']);
      const label = flags.label || await ask('Label for this inbox: ');
      return connected(await connectOutlook({ label, email: flags.email, displayName: flags['display-name'], onUrl: showUrl(`Microsoft sign-in for "${label}"`) }));
    }
    case 'add-imap': {
      const label = flags.label || await ask('Label for this inbox: ');
      const email = flags.email || await ask('Email address: ');
      const password = flags['password-env'] ? undefined : await ask(`Password or app password for ${email} (hidden): `, { hidden: true });
      return connected(await connectImap({
        label, email, password, passwordEnv: flags['password-env'], username: flags.username, displayName: flags['display-name'],
        preset: flags.preset, imapHost: flags['imap-host'], imapPort: flags['imap-port'], smtpHost: flags['smtp-host'], smtpPort: flags['smtp-port'],
      }));
    }
    case 'list': {
      const config = loadConfig();
      if (!config.accounts.length) stdout.write('No inboxes connected yet. Run inbox-hub to open the setup page.\n');
      for (const a of config.accounts.map(publicAccount)) {
        stdout.write(`${a.label.padEnd(24)} ${String(a.email).padEnd(36)} ${a.provider.padEnd(8)} ${a.can_send ? 'drafts + send' : 'drafts only'}\n`);
      }
      return undefined;
    }
    case 'test': {
      const results = await testInboxes(rest[0] ?? flags.label);
      if (!results.length) stdout.write('No inboxes connected yet.\n');
      for (const r of results) {
        stdout.write(r.ok ? `OK    ${r.label} (${r.email}) latest: "${r.latest_subject ?? '(empty)'}"\n` : `FAIL  ${r.label} (${r.email}): ${r.error}\n`);
      }
      if (results.some((r) => !r.ok)) process.exitCode = 1;
      return undefined;
    }
    case 'allow-send':
    case 'block-send': {
      const inbox = setAllowSend(rest[0] ?? flags.label, command === 'allow-send', typeof flags.only === 'string' ? flags.only : undefined);
      const limit = inbox.send_only_to ? ` (only to ${inbox.send_only_to.join(', ')})` : '';
      stdout.write(`"${inbox.label}": ${inbox.can_send ? `Claude may send after you approve each email${limit}` : 'drafts only'}.\n`);
      return undefined;
    }
    case 'daily-report': {
      const result = setDailyReport({ sendTo: rest[0] ?? flags.to, from: flags.from, showInChat: !flags['no-chat'], lock: !flags['no-lock'] });
      const r = result.daily_report;
      stdout.write(r ? `Daily report: emailed to ${r.send_to} from "${r.from_inbox}"${r.show_in_chat ? ', and shown in Claude' : ''}.\n` : 'Daily report turned off.\n');
      return undefined;
    }
    case 'vips': {
      const result = rest.length ? setVips(rest) : { vips: loadConfig().vips ?? [] };
      stdout.write(result.vips.length ? `VIPs: ${result.vips.join(', ')}\n` : 'No VIPs set.\n');
      return undefined;
    }
    case 'timezone': {
      const zone = rest.length ? setTimeZone(rest[0]).time_zone : loadConfig().timeZone ?? null;
      stdout.write(zone ? `Time zone: ${zone}\n` : 'No time zone saved; using this computer\'s.\n');
      return undefined;
    }
    case 'rename': {
      const inbox = renameInbox(rest[0], rest[1]);
      stdout.write(`Renamed to "${inbox.label}".\n`);
      return undefined;
    }
    case 'remove': {
      const inbox = removeInbox(rest[0] ?? flags.label);
      stdout.write(`Removed "${inbox.label}". For Google or Microsoft, also revoke access in that account's security settings.\n`);
      return undefined;
    }
    case 'export': {
      // One secret value for cloud or scheduled Claude runs (INBOX_HUB_ACCOUNTS). Contains credentials.
      const config = loadConfig();
      const only = rest.length ? rest.map((key) => findAccount(config, key)) : config.accounts;
      process.stderr.write('This value contains your inbox credentials. Store it only as a secret.\n');
      const dailyReport = config.dailyReport && only.some((a) => a.id === config.dailyReport.fromInbox) ? { dailyReport: config.dailyReport } : {};
      stdout.write(`${Buffer.from(JSON.stringify({ version: 1, oauthClients: config.oauthClients, accounts: only, ...dailyReport, ...(config.vips?.length ? { vips: config.vips } : {}), ...(config.rules?.length ? { rules: config.rules } : {}), ...(config.snippets?.length ? { snippets: config.snippets } : {}), ...(config.timeZone ? { timeZone: config.timeZone } : {}), ...(config.license ? { license: config.license } : {}) })).toString('base64')}\n`);
      return undefined;
    }
    case 'license': {
      const { setLicense } = await import('../server/update-install.mjs');
      const result = await setLicense(rest[0] ?? '');
      if (result.removed) { stdout.write('License key removed. Rora won\'t check for updates.\n'); return undefined; }
      const c = result.check;
      if (c.license_invalid) { process.exitCode = 1; stdout.write(`Saved, but ${c.error}\n`); return undefined; }
      stdout.write(`License key saved (${result.license}). ${c.error ? c.error : c.update_available ? `Rora ${c.latest} is ready: run inbox-hub update` : 'You have the newest version.'}\n`);
      return undefined;
    }
    case 'update': {
      const updates = await import('../server/update-install.mjs');
      const changes = (r) => (r.changes ?? []).flatMap((c) => (c.notes ?? []).map((n) => `  - ${n}`)).join('\n');
      if (flags.check) {
        const r = await updates.checkNow({ install: flags.cloud ? 'cloud' : 'desktop' });
        if (r.error || r.needs_license) { process.exitCode = 1; stdout.write(`${r.error ?? 'Add your license key first: inbox-hub license IHUB-XXXX-XXXX-XXXX-XXXX-XXXX'}\n`); return undefined; }
        if (!r.enabled) { stdout.write('This copy of Rora doesn\'t check for updates.\n'); return undefined; }
        stdout.write(r.update_available ? `Rora ${r.latest} is ready (you have ${r.current}):\n${changes(r)}\n` : `You have the newest version (${r.current}).\n`);
        return undefined;
      }
      if (!flags.cloud) {
        const r = await updates.installDesktopUpdate({ open: openBrowser, force: Boolean(flags.force) });
        if (r.up_to_date) { stdout.write(`You have the newest version (${r.version}).\n`); return undefined; }
        stdout.write(`Downloaded Rora ${r.version} to ${r.saved_to}\n${changes(r)}\nClaude is opening it: click Install. Your inboxes and settings stay as they are. If nothing opens, double-click that file.\n`);
        return undefined;
      }
      const previous = typeof flags.from === 'string' ? expandHome(flags.from) : (existsSync(join('cloud', 'wrangler.jsonc')) ? '.' : undefined);
      const r = await updates.fetchCloudUpdate({ into: typeof flags.into === 'string' ? expandHome(flags.into) : undefined, previous, force: Boolean(flags.force) });
      if (r.up_to_date) { stdout.write(`Your cloud copy is on the newest version (${r.version}).\n`); return undefined; }
      stdout.write(`Rora ${r.version} is in ${r.folder}\n${changes(r)}\n`);
      stdout.write(r.kept_settings_from ? `Kept your Cloudflare settings from ${r.kept_settings_from}.\n` : 'Using the default Cloudflare settings (no existing copy found; pass --from <folder> to keep yours).\n');
      const deploy = ['npx', 'wrangler', 'deploy', '--config', 'cloud/wrangler.jsonc'];
      const go = flags.yes || (await ask('Redeploy it to your Cloudflare account now? Your secrets stay as they are. [y/N] ')).toLowerCase().startsWith('y');
      if (!go) { stdout.write(`When you're ready, run these two lines (Mac, Windows or Linux):\n  cd "${r.folder}"\n  ${deploy.join(' ')}\n`); return undefined; }
      const code = await new Promise((done) => {
        const child = spawn(deploy[0], deploy.slice(1), { cwd: r.folder, stdio: 'inherit', shell: process.platform === 'win32' });
        child.on('error', () => done(1));
        child.on('exit', done);
      });
      if (code !== 0) { process.exitCode = code || 1; stdout.write(`The deploy didn't finish. Run it again from ${r.folder}: ${deploy.join(' ')}\n`); return undefined; }
      stdout.write(`Rora Cloud ${r.version} is live. Claude picks it up on its next connection.\n`);
      return undefined;
    }
    case 'where':
      stdout.write(`${configPath()}\n`);
      return undefined;
    case 'local-command': {
      const line = localCommand();
      stdout.write(flags.json ? `${JSON.stringify(localServerConfig(), null, 2)}\n` : `${line}\n`);
      return undefined;
    }
    default:
      stdout.write(HELP);
      return undefined;
  }
}

// Also true when launched through a symlink (for example from the plugin's bin folder on PATH).
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`inbox-hub: ${error.message}\n`);
    process.exit(1);
  });
}
