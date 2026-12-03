// Owner preferences that make Rora act like a chief of staff: VIPs and house rules.
// Kept with the inboxes in accounts.json and included in export, so a hosted copy has them too.

import { loadConfig, saveConfig } from './config.mjs';
import { normalizeVips, validTimeZone } from './chief.mjs';

// People whose email always matters (clients, partners, family). Full addresses or
// whole domains. Used by vip_email and to keep them out of the noise report.
export function setVips(list) {
  const config = loadConfig();
  const vips = normalizeVips(list);
  if (vips.length) config.vips = vips; else delete config.vips;
  saveConfig(config);
  return { vips };
}

// House rules in plain English ("Anything from the county is urgent", "Never reply to
// vendors on weekends"). Claude reads them with every triage and briefing.
export function setRules(list) {
  const config = loadConfig();
  const items = (Array.isArray(list) ? list : String(list ?? '').split('\n'))
    .map((r) => String(r).replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (items.length > 30) throw new Error('Keep it to 30 rules or fewer.');
  const tooLong = items.find((r) => r.length > 300);
  if (tooLong) throw new Error(`Keep each rule under 300 characters: "${tooLong.slice(0, 40)}..."`);
  if (items.length) config.rules = items; else delete config.rules;
  saveConfig(config);
  return { rules: items };
}


// Snippets: saved answers the owner reuses (pricing, directions, how booking works).
// Saving a snippet with empty text deletes it.
export function setSnippet({ name, text }) {
  const key = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!key || key.length > 60) throw new Error('Give the snippet a short name (up to 60 characters).');
  const body = String(text ?? '').trim();
  if (body.length > 4000) throw new Error('Keep a snippet under 4000 characters.');
  const config = loadConfig();
  const snippets = (config.snippets ?? []).filter((s) => s.name.toLowerCase() !== key.toLowerCase());
  if (body) {
    if (snippets.length >= 50) throw new Error('You can keep up to 50 snippets. Delete one first.');
    snippets.push({ name: key, text: body });
  }
  if (snippets.length) config.snippets = snippets; else delete config.snippets;
  saveConfig(config);
  return { snippets: snippets.map((s) => s.name) };
}

// The owner's time zone (IANA name such as America/Chicago), so calendar times read
// right on a hosted server that runs in UTC. Empty clears it.
export function setTimeZone(zone) {
  const config = loadConfig();
  const value = String(zone ?? '').trim();
  if (value && !validTimeZone(value)) throw new Error(`"${value}" is not a time zone. Use a name like America/Chicago.`);
  if (value) config.timeZone = value; else delete config.timeZone;
  saveConfig(config);
  return { time_zone: value || null };
}
