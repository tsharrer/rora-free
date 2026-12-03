// Who offers hosting for this copy of Rora (shown on the setup page under
// "Where Rora runs"). Change this if you resell or give away Rora;
// set it to null to hide the hosted option.
export const HOSTED_BY = null; // Better Monday doesn't host Rora for buyers or set it up for them.

// Where this copy checks for new versions with the buyer's license key. Only the key, the
// version number and how it's installed (desktop or cloud) are sent; never anything about inboxes.
// Set it to null in copies you give away or resell: then Rora never checks for updates and
// never contacts anyone but the user's own email and calendar providers.
export const UPDATES = {
  endpoint: 'https://bettermondayservices.com/api/inbox-hub/update',
  name: 'Better Monday',
  contact: 'hello@bettermondayservices.com',
};

// A "Make a copy" link to a Google Sheet that already holds the Drive bridge script
// (drive-bridge/DriveBridge.gs), so buyers add Google Drive in a few clicks. Share the sheet as
// "Anyone with the link: Viewer" and use its link with /edit replaced by /copy. null: the setup
// page shows the paste-the-code steps instead.
export const DRIVE_BRIDGE_TEMPLATE = null;

// Our own Microsoft app registration (a public "mobile and desktop" client, no secret), so buyers
// sign in to Outlook and Microsoft 365 in one click instead of registering their own app.
// null: the setup page shows the register-your-own-app steps. White-label copies keep it null.
export const MICROSOFT_CLIENT_ID = null;
