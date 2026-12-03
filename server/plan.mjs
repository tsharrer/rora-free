// Free vs paid. The free edition (the public plugin listed in Claude's directory) is email only:
// every inbox type, reading, searching, triage, drafting and sending. Everything else (calendars,
// Google Drive, Docs, Sheets, Slides, Forms, and any tool added later) is in the paid full version,
// which is never published. The list below is an allowlist on purpose: a new tool is paid unless
// it is added here.

export const FREE_TOOLS = new Set([
  'open_inbox_setup',
  'list_inboxes',
  'search_email',
  'recent_email',
  'read_email',
  'read_thread',
  'triage_email',
  'follow_ups',
  'noise_report',
  'set_vips',
  'set_house_rules',
  'save_snippet',
  'draft_email',
  'send_email',
]);

export const UPGRADE_URL = 'https://bettermondayservices.com/inbox-hub';

export function toolsForEdition(tools, edition) {
  return edition === 'free' ? tools.filter((t) => FREE_TOOLS.has(t.name)) : tools;
}

// What list_inboxes says in the free edition, so Claude can answer "can you do X" honestly.
export function editionInfo(edition, { upgradeUrl = UPGRADE_URL } = {}) {
  if (edition !== 'free') return null;
  return {
    edition: 'free',
    includes: 'email: every connected inbox',
    not_included: 'calendars, Google Drive, Docs, Sheets, Slides, Forms and other non-email tools',
    upgrade_url: upgradeUrl,
    tell_user: 'Only if the user asks for something outside email: say it is in the full version (upgrade_url). After buying, they open the full-version installer from their download page; this free version then steps aside on its own.',
  };
}
