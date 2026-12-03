// One search syntax for every provider: a Gmail-style subset.
//   from:ana  to:me  subject:"invoice due"  is:unread  is:read  newer_than:3d
//   older_than:2d  after:2026/11/01  before:2026-11-20  plus free words.
// Gmail accounts receive the query unchanged (Gmail understands more operators);
// IMAP accounts get this subset translated into IMAP SEARCH criteria.

export function tokenize(query = '') {
  const tokens = [];
  const pattern = /(-?)([a-z_]+:)?("([^"]*)"|\S+)/gi;
  let match;
  while ((match = pattern.exec(query))) {
    const [, negate, keyPart, rawValue, quoted] = match;
    const value = quoted ?? rawValue;
    tokens.push({ negate: Boolean(negate), key: keyPart ? keyPart.slice(0, -1).toLowerCase() : null, value });
  }
  return tokens;
}

function parseDate(value) {
  const match = String(value).match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (match) return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (/^\d{9,11}$/.test(value)) return new Date(Number(value) * 1000);
  return null;
}

function parseAge(value, now) {
  const match = String(value).match(/^(\d+)([hdmy])$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = { h: 3600e3, d: 86400e3, m: 30 * 86400e3, y: 365 * 86400e3 }[match[2].toLowerCase()];
  return new Date(now.getTime() - amount * unit);
}

// Returns { criteria: string[], since: Date|null, before: Date|null, unsupported: string[] }.
// `since`/`before` are exact cutoffs to apply after fetching, because IMAP dates are day-granular.
export function toImapSearch(query = '', now = new Date()) {
  const criteria = [];
  const unsupported = [];
  let since = null;
  let before = null;
  const quote = (value) => `"${String(value).replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const imapDate = (date) => {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${date.getUTCDate()}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
  };
  const add = (negate, criterion) => criteria.push(negate ? `NOT ${criterion}` : criterion);

  for (const { negate, key, value } of tokenize(query)) {
    switch (key) {
      case null: add(negate, `TEXT ${quote(value)}`); break;
      case 'from': add(negate, `FROM ${quote(value)}`); break;
      case 'to': add(negate, `TO ${quote(value)}`); break;
      case 'cc': add(negate, `CC ${quote(value)}`); break;
      case 'subject': add(negate, `SUBJECT ${quote(value)}`); break;
      case 'is': {
        const flag = value.toLowerCase();
        if (flag === 'unread') add(negate, 'UNSEEN');
        else if (flag === 'read') add(negate, 'SEEN');
        else if (flag === 'starred' || flag === 'flagged') add(negate, 'FLAGGED');
        else unsupported.push(`is:${value}`);
        break;
      }
      case 'newer_than':
      case 'after': {
        const date = key === 'after' ? parseDate(value) : parseAge(value, now);
        if (!date) { unsupported.push(`${key}:${value}`); break; }
        since = date;
        criteria.push(`SINCE ${imapDate(date)}`);
        break;
      }
      case 'older_than':
      case 'before': {
        const date = key === 'before' ? parseDate(value) : parseAge(value, now);
        if (!date) { unsupported.push(`${key}:${value}`); break; }
        before = date;
        // IMAP BEFORE is exclusive of the day, so ask for the day after and trim later.
        criteria.push(`BEFORE ${imapDate(new Date(date.getTime() + 86400e3))}`);
        break;
      }
      default:
        unsupported.push(`${key}:${value}`);
    }
  }
  if (!criteria.length) criteria.push('ALL');
  return { criteria, since, before, unsupported };
}
