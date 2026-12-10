# Chrome Web Store listing

Copy these into the [developer dashboard](https://chrome.google.com/webstore/devconsole). Build the zip with `python scripts/package_extension.py`.

## Store listing

**Name:** ActionAlert AI for Gmail

**Description:**

Never miss a deadline in your email.

ActionAlert AI marks urgent emails in your Gmail inbox and helps you act on them.

- See URGENT and Not urgent tags in your inbox
- Find deadlines and tasks in urgent emails (optional, uses Google Gemini)
- Add emails to a to-do list sorted by deadline
- Add deadlines to Google Calendar
- Set reminders, mute senders, or mark senders as always urgent

You choose what it may do. Nothing is checked until you turn it on. When it is on, email text is sent to the ActionAlert server to check urgency. If you allow it, urgent emails you open are also sent to Google Gemini to find deadlines. There are no ads, and your data is not sold.

ActionAlert can make mistakes, so keep checking your inbox. An URGENT tag does not mean an email is genuine.

ActionAlert AI is an independent project and is not made or endorsed by Google.

**Category:** Choose the closest productivity or workflow category
**Language:** English

**Still needed:** at least one 1280 x 800 screenshot and a 440 x 280 promotional image. Use made-up emails, never a real inbox.

## Privacy

**Single purpose:** Helps people notice and act on urgent emails in Gmail.

| Permission | Reason |
|---|---|
| `storage` | Saves the user's choices, to-do list, sender rules and recent results. |
| `alarms` | Runs the reminders the user sets. |
| `notifications` | Shows those reminders. |
| `mail.google.com` (content script) | Reads the emails shown in Gmail to check their urgency, and adds tags and buttons. |
| `actionalert-ai.onrender.com` | The server that checks urgency and finds deadlines. |

**Remote code:** No. All code is in the package.

**Data collected:** Personal communications (email text) and personally identifiable information (names or addresses can appear in emails). Email text can also contain financial, health or other personal details, so tick those categories too if the form's definitions cover them.

**Privacy policy:** https://actionalert-ai.onrender.com/privacy.html

## Distribution

**Visibility:** Unlisted

## Notes for the reviewer

1. Install the extension. A setup page opens.
2. Tick the first two choices and press "Save and start".
3. Open Gmail. Tags appear in the inbox list.
4. Open an urgent email to see its deadline, tasks and buttons.
5. Click the extension icon to see the to-do list and settings.

No account is needed. The server can take about a minute to respond after a quiet period.
