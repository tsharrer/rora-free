---
description: Open the Rora setup page to connect, check or remove email inboxes
---

Call the `open_inbox_setup` tool. Tell the user that a setup page opened in their browser, with step-by-step instructions for Gmail, Outlook/Microsoft 365 and other email. They type passwords on that page, never in this chat. Give them the link from the tool result in case no tab opened.

When they say they're done, call `list_inboxes` and confirm what is connected, including which inboxes Claude may send from.

Never ask the user to paste a password, app password, client secret or token into the chat.
