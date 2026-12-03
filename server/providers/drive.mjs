// Free edition: Google Drive, Docs, Sheets, Slides and Forms are in the full version only.
const PAID = 'Google Drive and the other Google tools are in the full version of Rora.';
export const FOLDER = 'application/vnd.google-apps.folder';
export const GOOGLE_TYPES = {};
export const MAX_CREATE_CHARS = 0;
export const BRIDGE_URL = /^$/;
export const GOOGLE_DRIVE_SCOPES = [];
export class DriveClient { constructor() { throw new Error(PAID); } }
export function checkBridge() { throw new Error(PAID); }
export async function bridgeCall() { throw new Error(PAID); }
export function bridgeFetch() { throw new Error(PAID); }
export async function bridgeEdit() { throw new Error(PAID); }
export function publicFile(f = {}) { return f; }
export function quote(value) { return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`; }
