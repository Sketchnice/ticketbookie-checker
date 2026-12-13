# TicketBookie checker

GitHub runs `check.mjs` every 5 minutes, for free (this repository is public; your site's code stays private). Each run asks your TicketBookie site what to watch, then:

- **Movies**: checks District once a minute and tells your site when a show you want is on sale.
- **RCB home matches**: checks the RCB shop's match list every 20 seconds and tells your site when your match goes on sale.
- **IRCTC trains**: calls your site at the minute a booking reminder is due (the evening before, 15 minutes before, and when booking opens).
- **Movie list**: when your site's list of District movies and theatres is over 3 hours old (District blocks your site's own server), reads District's two public list pages and sends their text and links to your site. At most once every 2 hours. If District blocks GitHub too, your site shows that under **Settings → District → Test**.

Your site sends the alerts to every phone and computer where alerts are turned on (no app needed), and through ntfy for anyone who uses it.

## Setup

In this repository: **Settings → Secrets and variables → Actions → New repository secret**.

| Secret | Value |
| --- | --- |
| `SITE_URL` | Your TicketBookie address, like `https://ticketbookie.vercel.app` (nothing after the name) |
| `CHECKER_KEY` | The checker key from TicketBookie → Settings → Automatic Checks (only the owner sees it) |

Then open **Actions → TicketBookie checks → Run workflow** once. After that it runs by itself.

`SITE_PASSPHRASE` (the old family code) still works in place of `CHECKER_KEY` while it's set on the site.

## Good to know

- GitHub sometimes starts its timer a few minutes late when it's busy. Train reminders that are late are still sent by the next run.
- GitHub switches off timed workflows in public repositories after 60 days without changes. The **Keep checks switched on** workflow switches them on again every week. If the site ever says **Checks Stopped**, open the Actions tab and switch **TicketBookie checks** back on.
- The log is public, so it shows only counts, never names, films, matches or journeys.
