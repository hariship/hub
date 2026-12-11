# Hub

One key press → your availability is updated on **your Slack workspaces and WhatsApp**,
with auto-replies while you're away, an inbox of what came in, automatic **Meeting** from
your calendars, and a phone app. Everything runs on your Mac: no server, no subscription.

<p align="center"><img src="docs/screenshot.png" width="300" alt="Hub on a phone: current status, and buttons for In, Away, Meeting, Out, Work and Sleep"></p>

Why I built it: [Finally built the personal hub I kept putting off](https://blog.haripriya.org/post/finally-built-the-personal-hub-i-kept-putting-off).

**What you get**
- **One key, everywhere:** In, Away, Meeting, Out, Sleep… each sets Slack (several workspaces) and your WhatsApp About.
- **Auto-replies while you're away:** WhatsApp to the people you choose; Slack DMs, as you, in your own words.
- **Inbox:** everything that came in while you were away, in one list.
- **Calendar:** switches to Meeting by itself and back after.
- **Phone app:** a PWA over your private Tailscale network, password protected.
- **Money (optional):** this month's spending from your bank's alert emails, read on your Mac only.

## Quick start

Needs macOS and Node 22+.

```sh
git clone https://github.com/hariship/hub && cd hub
npm install
cp .env.example .env                    # SLACK_WORKSPACES + each workspace's d cookie (see Slack below)
cp presets.example.json presets.json    # your statuses and wording
cp autoreply.example.json autoreply.json
bin/install-agent                       # starts now and at every login
open http://localhost:7777/app
```

Optional: WhatsApp (`WHATSAPP_ENABLED=1`, `bin/install-chrome`, then scan the QR at
`localhost:7777/whatsapp`), hotkeys with skhd (`bin/gen-hotkeys`), and the phone app with
`tailscale serve --bg 7778`. Details below.

> **Unofficial.** Hub is a personal project, not affiliated with or endorsed by Slack, WhatsApp or Meta.
> It drives WhatsApp Web through [whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js), which
> WhatsApp's terms don't allow; your account could be restricted. Keep auto-replies to people you know,
> keep the daily limit low, and use it at your own risk.

![architecture](docs/architecture.png)

The diagram shows the components: the processes and modules running on the MacBook, the phone, and
the services they talk to. It reads from the inputs at the top and left to the services on the right.

**Inputs.** Three local clients call `server.js` over plain HTTP on port 7777, with no password
because it only listens on the Mac itself:
- **skhd**, for the hotkeys (Control Option 1 to 8, or F13 to F20)
- the **SwiftBar** menu-bar plugin
- the **`st`** command, through `bin/preset`

The **iPhone Hub app** (a PWA) reaches the Mac over your Tailscale tailnet, which is encrypted
with WireGuard. **tailscaled** terminates HTTPS with `tailscale serve` and forwards to a second
listener on port 7778, where **`auth.js`** checks the login cookie and only allows the app,
status, preset buttons and inbox.

**The queue.** Both listeners feed one **preset queue** inside the single Node process. It isn't
an external queue: it's a promise chain that applies one press at a time, plus a single
"latest press wins" slot for WhatsApp.

**Calendar.** **`calendar.js`** also feeds the queue. Every 30 seconds it checks two sources and
switches you to Meeting during real meetings:
- **Google Calendar** secret iCal feeds, fetched every 2 minutes
- **HubCalendar.app**, a separate EventKit helper started by launchd every 60 seconds, which
  writes macOS Calendar events to a JSON file

**Outputs.**
- **Slack (first):** the queue calls **`slack.js`**, which reaches the Slack Web API for
  each workspace in `SLACK_WORKSPACES` over HTTPS, using your browser's login cookie.
- **WhatsApp (second):** the queue calls **`whatsapp.js`**, which drives a **headless Chrome**
  running WhatsApp Web through whatsapp-web.js and the Chrome DevTools Protocol. That Chrome keeps
  a WebSocket open to WhatsApp's servers as a linked device. It sets your About, sends
  auto-replies, and passes incoming messages back to the hub.

**Storage.** Everything the hub writes lives in **`~/.hub/`**:
- the current state
- the inbox log
- who has had a reply or a greeting today
- phone login sessions
- the calendar file
- WhatsApp's Chrome profile

Settings that you edit yourself (`presets.json` and `autoreply.json`) stay in the repo.
**caffeinate** is started only during Sleep, to keep the Mac awake.

The editable source is `docs/architecture.excalidraw` (open it at excalidraw.com).

## Presets

Presets live in **`presets.json`** (copy it from `presets.example.json`; it isn't committed, so your
wording and workspace names stay private). Each preset sets:

| Field | What it does |
|---|---|
| `label`, `icon`, `color` | name, emoji and colour in the menu bar and the Hub app |
| `key` | hotkey number: Control Option *key* and F(12+*key*); also the order of buttons |
| `aliases` | extra names for `st`, e.g. `["meet"]` |
| `calendarOverridable` | `true` → switched to Meeting during meetings and restored after |
| `keepAwake` | `true` → `caffeinate` keeps the Mac awake (e.g. a Sleep preset, so auto-replies keep working) |
| `endsAfterMinutes` / `endsAt` | the preset ends on its own after N minutes, or at the next `"HH:MM"`; Slack/WhatsApp expiry follow it |
| `then` | what to switch to when it ends: a preset name, or `"previous"` (default) |
| `slack` | Slack status text, emoji, presence, Do Not Disturb minutes, expiry, the same for every workspace |
| `slackByWorkspace` | per-workspace Slack settings instead, e.g. "working" in one, "away" in the other |
| `whatsapp` | About text and emoji, `autoReply` (first reply of the day) and optional `changed` (the reply after a status change; made from `autoReply` if left out); `{until}` = end time |

The example ships with **In, Away, Meeting** (ends after 60 min), **Out, Work A** (working in one
workspace, away in the other), **Sleep** (until 09:00, then In) and **Personal work**. Restart the hub after editing.

## Ways to change status

| Where | How |
|---|---|
| Keyboard | Control Option + each preset's `key` (skhd): `bin/gen-hotkeys >> ~/.config/skhd/skhdrc && skhd -r` |
| Menu bar | SwiftBar plugin `menubar/hub.10s.sh`: status, per-target results, calendar, 📥 Inbox |
| Terminal | `st` (show) · `st <preset or alias>`, e.g. `st away`, `st meet` (link `bin/st` into your `PATH`) |
| Phone | the **Hub** app (PWA) at your Tailscale address, with Status and Inbox tabs (see below) |
| Calendar | automatic Meeting for real meetings (2+ people, accepted, not all-day/free/declined) |

## Run

```sh
cp .env.example .env                       # Slack workspaces + d cookies, WhatsApp, calendars, HUB_PASSWORD
cp presets.example.json presets.json       # your statuses and wording
cp autoreply.example.json autoreply.json   # who gets WhatsApp auto-replies
npm install
bin/install-agent           # launchd: starts at login, restarts on crash (uninstall: bin/install-agent uninstall)
npm test                    # calendar rules
```

Logs: `~/Library/Logs/hub/hub.log` and `hub.err.log`. Your data (WhatsApp login, inbox, settings, finance)
lives in `~/.hub/`; set `HUB_DIR` in `.env` to keep it elsewhere, e.g. `./.data` next to the code (gitignored).
The menu bar shows 💾 when less than 2 GB of disk is free. If WhatsApp's Chrome dies, the hub restarts it;
a second copy of the hub exits with a clear "port already in use" message.

### Slack

Uses your browser session: the `d` cookie (`xoxd-…`) from `https://<workspace>.slack.com`
(DevTools → Application → Cookies) is exchanged for the web client token. Keep it only in `.env`;
signing out of Slack in the browser invalidates it. Slack allows ~2 quick status changes, then the
hub waits for `Retry-After` (~6 s).

### WhatsApp

`WHATSAPP_ENABLED=1`, then open `http://localhost:7777/whatsapp` and scan the QR
(WhatsApp → Settings → Linked devices). Its own Chrome profile lives in `~/.hub/whatsapp/`.

- **About** is set with WhatsApp Web's internal `WAWebTextStatusAction.setMyTextStatus`
  (`whatsapp-web.js`' own `setStatus` no longer works). Internal API: may break when WhatsApp
  ships changes; the menu bar shows ❌ WhatsApp if it does.
- **On demand:** Chrome (~1.4 GB) runs only while auto-reply is active and closes 2 min after **In**.
- **Settings tab** (Hub app, `/settings`): switch auto-reply On / Log only / Off and change the limits
  below with a tap; saved in `~/.hub/settings.json`, which overrides `.env`.
- **Behaves like a person:** "typing…" for a random 3–8 s before each reply, and at most **30 auto-replies
  a day** (`dailyLimit`), then messages are only logged.
- **Auto-reply** (`WHATSAPP_AUTOREPLY=off|dryrun|on`, or the Settings tab) only answers incoming messages from
  `autoreply.json`: exact names, name prefixes (spaces ignored, so `Team|` matches `Team | Alex`),
  groups, and your self chat. The `greeting` is added to a person's first reply of the day. Unknown numbers are off by default (WhatsApp hides many senders behind
  privacy ids, so saved contacts can look unknown). Each chat gets one reply per status per day:
  nothing more while the status stays the same, and one short `changed` reply after a status change
  (at least 4 hours apart, `repeatAfterMinutes`). A reply that names an end time that has passed is never sent.
  No auto-replies for 15 minutes after you send a WhatsApp message yourself (`activePauseMinutes`),
  so people you're chatting with don't get one. If whatsapp-web.js can't show a QR for a new link,
  the hub reads it off the WhatsApp page and shows it at `/whatsapp`. After a fresh QR link there's a 30-minute grace period while contacts sync.
  Messages that arrive more than `AUTOREPLY_MAX_DELAY_MINUTES` (15) late, e.g. after the Mac slept,
  are logged but not answered, and duplicates are ignored.
- **Slack auto-reply** (`SLACK_AUTOREPLY=off|dryrun|on`, or the Settings tab) answers **1:1 DMs only**, as you,
  and only in a workspace where the current status is away (presence away or DND). Channels, group DMs,
  threads and bots are never answered. Same once-per-status rule, 4-hour gap and late-message rule as WhatsApp. Failed status updates
  (no internet) are retried every minute until they work or the status changes. Wording per status
  in `presets.json` → `slackReply: { text, formal }` (`{name}`, `{until}`); who gets the formal wording, or
  no reply at all, in `autoreply.json` → `slack: { formal: [], skip: [] }`. It uses the same browser session
  as status updates, so check your workplace's rules before turning it on.
- **Own browser:** run `bin/install-chrome` once to give the hub a private "Chrome for Testing" in
  `.data/chrome`. Without it the hub borrows your installed Chrome in hidden mode, and macOS can then treat
  that hidden copy as "Chrome is open", so clicking Chrome in the Dock shows nothing. `CHROME_PATH` overrides both.
- **Inbox:** `http://localhost:7777/inbox`, every message received while you're not In: a chat list
  (newest first, 15 at a time); tap one to read it. Stored only in `~/.hub/inbox.jsonl`.
  Messages are kept `INBOX_KEEP_DAYS` (default 30, `0` = forever), at most `INBOX_MAX_MESSAGES`
  (5000, newest kept); the hub clears older ones at start and once a day. Long messages are cut at 4,000 characters.

### Money (bank statements)

The **Money** tab shows how much you spent this month (1st to the end of the month), each day, by
category and by place, compared with last month, plus income and investments.

- **Add statements:** download your account statement as **.xls / .xlsx / .csv** from net banking and
  tap **Upload**, or drop it into `~/.hub/finance/statements/` (checked every 5 minutes). Most Indian bank
  formats work (it finds the Date / Narration / Withdrawal / Deposit columns); overlapping statements
  are not double-counted.
- **Not counted as spending:** transfers between your own accounts (set `FINANCE_SELF_NAMES` to your name
  as banks print it), recurring deposits and SIPs (shown as Invested), refunds (subtracted).
- **Categories:** built-in rules for common merchants; change any transaction's category in the app and
  similar payments follow. Your rules are saved in `~/.hub/finance/rules.json`.
- **Stored only on your Mac** in `~/.hub/finance/finance.db` (SQLite, built into Node). Currency:
  `FINANCE_CURRENCY` (default `INR`).

#### Live spending from Gmail (bank alert emails)

Banks email an alert for every transaction (including small UPI payments, which often get no SMS).
Hub reads only those emails, read-only, every 2 minutes.

1. In [Google Cloud Console](https://console.cloud.google.com): create a project, enable the **Gmail API**.
2. **OAuth consent screen**: External, add your email, then **Publish app** (it stays "unverified", which
   is fine for personal use; publishing stops Google expiring the sign-in every 7 days).
3. **Credentials → OAuth client ID → Web application**, redirect URI
   `http://localhost:7777/finance/google/callback` (and `https://<your-mac>.<tailnet>.ts.net/finance/google/callback`
   to sign in from the phone).
4. Download the client JSON and save it as `~/.hub/finance/google-client.json` (or put `GOOGLE_CLIENT_ID`
   and `GOOGLE_CLIENT_SECRET` in `.env`), restart Hub, then open
   **Settings → Money · Gmail → Sign in with Google**.

Alert senders for HDFC, Axis, ICICI, Kotak and SBI are built in; set `FINANCE_ALERT_SENDERS` to use
your own list. **Settings → Money** sets how many months to keep (`financeMonths`, default 1 = this
month from the 1st) and has **Recalculate** to rebuild from scratch.

### Calendar

- Google: put each calendar's **secret** iCal address in `.env` as `CAL_<NAME>=…/private-…/basic.ics`.
- macOS Calendar (for accounts without iCal links): `bin/build-calendar-helper`, set
  `CAL_MAC_CONTAINS` and re-run `bin/install-agent`; grant Calendar access once.
- The calendar only overrides presets with `"calendarOverridable": true`. A manual press during a meeting wins until
  the meeting ends.

### Phone app (PWA over Tailscale)

```sh
# .env: HUB_PASSWORD=<8+ chars>
tailscale serve --bg 7778        # https://<mac>.<tailnet>.ts.net, tailnet only
tailscale serve --https=443 off  # to stop
```

Open the address in Safari or Chrome on the phone (Tailscale on, same tailnet), log in once
(cookie lasts 180 days), then **Share → Add to Home Screen**.
Port 7778 always requires the password and only serves the app, status, preset buttons and inbox.
The WhatsApp QR, debug and calendar endpoints are never exposed (a QR scan from someone else would
link your WhatsApp to them). Five wrong passwords lock logins for 15 minutes; changing `HUB_PASSWORD`
logs out every phone.

## API (localhost:7777)

| | |
|---|---|
| `POST /preset/:name` | apply a preset |
| `GET /status` | current preset, per-target results, WhatsApp + calendar state, unseen inbox count |
| `GET /verify` | read the live status back from Slack and WhatsApp |
| `GET /presets` · `GET /calendar` | config / calendar snapshot |
| `GET /app` · `GET /inbox` · `GET /inbox.json` | phone app, inbox page and data |
| `GET /whatsapp` | link WhatsApp (QR), local only |

## Resource use (measured)

| | RAM | CPU |
|---|---|---|
| Hub (node) | ~145 MB | ~0% |
| WhatsApp Chrome (only while not In) | ~1.4 GB | 0.5–3% |
| skhd + SwiftBar + calendar helper | ~50 MB | ~0% |

## Files

```
src/server.js        HTTP hub, queue, calendar tick, phone port
src/slack.js         Slack web API (token from d cookie, rate-limit retries)
src/whatsapp.js      WhatsApp Web: About, auto-reply, inbox log
src/calendar.js      iCal + macOS Calendar → "in a meeting now?"
src/auth.js          phone-port password + sessions
src/app.html         phone app · src/inbox.html inbox · src/web/ theme, login, icons, manifest
presets.example.json    statuses template → presets.json (yours, not committed)
autoreply.example.json  auto-reply list template → autoreply.json (yours, not committed)
calendar-helper/     EventKit helper app (Swift)
menubar/             SwiftBar plugin
bin/                 preset, st, gen-hotkeys, install-agent, build-calendar-helper
docs/architecture.excalidraw   diagram source (open at excalidraw.com)
```

## License

MIT, see [LICENSE](LICENSE).
