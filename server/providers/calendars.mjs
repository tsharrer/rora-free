// Free edition: calendars are in the full version only.
export const GOOGLE_CALENDAR_SCOPES = [];
export const MS_CALENDAR_SCOPES = [];
const PAID = 'Calendars are in the full version.';
export async function googleEvents() { throw new Error(PAID); }
export async function outlookEvents() { throw new Error(PAID); }
