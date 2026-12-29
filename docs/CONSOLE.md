# Console guide

The console is available at `/console`. It uses a cookie session; gateway API keys do not sign you in to it. What you see depends on your role: `user`, `admin` or `root`. The server checks the role on every request, so hiding a page is a convenience, not the protection.

Amounts are shown in dollars. Hover one to see the exact quota units, or press the `dollars` button inside an amount field to type units instead.

The side menu starts folded to icons on screens of 1,000 pixels or less, until you choose otherwise. On a phone it is a drawer.

## Workspace

- **Overview** starts with what needs you: channels that switched themselves off, accounts with a key but no balance, keys about to expire, a failure spike, maintenance mode, unsettled holds. Below that are this month's totals, a daily chart, the most expensive models and people, and the latest failures. The System panel at the bottom shows how far away the database is, when the scheduler last ran and which version is live.
- **My account** is for everyone, ordinary users included: balance, credit codes, own keys, own usage, own password. Creating keys here is off until root turns on *People can create their own keys* in Site settings.
- **Playground** is a streaming chat through the gateway. It keeps the key in page memory only. Answers are capped at 4,096 tokens, 1 MiB and two minutes. Stopping does not guarantee that the provider stops charging. The cURL view uses `$FEMBOY_API_KEY`, never the key you typed.
- **Usage & logs** covers one UTC month: totals, a daily chart, and every request, filtered on the server by outcome, person, channel, key, exact model or request ID. Export writes everything that matches, up to 5,000 rows.

## Manage

- **Channels** are tried from the top. The arrows swap a channel with its neighbour. Open one to edit it; leave the key field empty to keep the sealed keys. *Test* sends one real one-token request and reports the time or the error. Testing a channel that is off never counts against it.
- **API keys** belong to a person and spend that person's balance. A key's own limit is what it may still spend; the bar shows spent against spent plus left.
- **Users** opens a side panel with Balance, Profile, Access and Activity. *Add* and *Take away* change the balance atomically, so a request that settles in between is not lost. Tick several people to add balance, change group or turn them on and off together. Deleted accounts keep their history and can be brought back from the *Deleted* filter.
- **Pricing** is per million tokens. *In use* lists the models your channels serve, *Set by you* your own prices. Models without a known price are billed at the fallback, and the page says so. The calculator includes group discounts.
- **Credit codes** are shown once, when they are made. Revoking a code or a batch stops the unused ones and leaves redeemed credit alone.

## System

- **Audit trail** shows changes as sentences, by day. Open a line for the exact action, target and stored details. Values of secret-looking fields are redacted before they are stored.
- **Site settings** cover branding, the announcement, sign-up, self-service keys, maintenance and defaults. Access and maintenance are root-only.
- **Scheduler** (root) connects cron-job.org. "Configured" means saved, not proof that jobs ran; check the run history at the scheduler.
- **Preferences** are per browser: theme, accent, text size, density, corners, cats, motion and effects.

## Safeguards worth knowing

- You cannot change your own role, turn yourself off or delete yourself, and the last active root account cannot be demoted, turned off or deleted.
- Admins manage ordinary users only. Root is needed for admin and root accounts.
- A key ID that is not yours answers exactly like one that does not exist.
- Escape, or a click beside a form with something typed in it, asks before throwing it away. The close and cancel buttons do not ask.

## Light effects

*All of them* is the default: the 3D adapts its sharpness to the device, and on one that still cannot keep up the objects stand still instead of moving. *Effects: Automatic* turns off the 3D, blur, large shadows, filters and self-running motion when the device reports 2 GB of memory or 2 cores or less (or 4 and 4), when the browser asks to save data, or when a page measures its typical frame above 30 ms. The measurement lasts for the tab. Nothing about layout or colour changes. How the 3D itself works is in [design/depth.md](design/depth.md).

## Keyboard

`Ctrl+K` or `Cmd+K` opens search: pages, people, keys, channels and a few actions. Arrows move, Enter opens, Escape closes. In the daily chart, the left and right arrows pick a day. In the playground, Enter sends and Shift+Enter starts a new line.
