// Free edition: no Drive or Google Workspace tools. They are in the full version only.
export const hasDrive = () => false;
export function driveTools() { return []; }
export function fileId(value) { return String(value ?? ''); }
