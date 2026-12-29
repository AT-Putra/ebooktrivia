# Development mode: a safe copy to try the whole flow

A second, separate copy of the app at `https://landing.<DEV_DOMAIN>/`. Affiliates see what a buyer sees: landing page, payment, ebook, trivia,
postback. Payments are always sandbox, and nothing done there reaches production. Code: `infra/devcopy/`, `apps/worker/src/dev-sync.ts`,
`apps/public/src/lib/dev-gate.ts`, the console page Settings, Development mode.

## Daily use (Owner)

1. Console `https://admin.<DEV_DOMAIN>/`, **Development mode**: save a **shared password** and give it to the people who may look.
2. They open `https://landing.<DEV_DOMAIN>/`, enter it once (it lasts 30 days on that browser), and buy with a sandbox payment.
3. **Take access away**: save a new password. Everyone is signed out and the page gets a new secret key within a minute.
4. **Let someone start over**: Development mode, Testers, **Reset**. It deletes that person's test orders and answers.
5. **Postback test**: Adnets, add a test adnet with the affiliate's own URL, allow it on the landing page, open the page with its click id. The
   calls and answers are in Reports, Postbacks.

## What is real and what is not

| Part | In the development copy |
|---|---|
| Program, set titles, pictures, prizes, dates, texts, landing page, leaderboard | copied from production within a minute of a change there, one way; edits made here last until then |
| Player names and numbers on the leaderboard | masked before they leave production |
| Trivia questions | samples. The real questions and answers never leave production |
| Payments | sandbox, locked in the code (`EBT_APP_MODE=development`, `packages/core/src/app-mode.ts`), whatever the settings say |
| Ebook, login code, login link | really sent, by e-mail and WhatsApp |
| Advertising pixels, Meta / TikTok server events | none |

## Why it cannot change production

- Its own containers, PostgreSQL server, Valkey, networks, passwords and sealing keys.
- One process touches production, `dev-sync`, as the login `ebt_devsync`, whose only right is to call `public.dev_export()`, a function that cannot write.
- `dev-sync` refuses to write to a database without the row `deployment.environment = "development"`, or on production's own server.
- `sudo infra/devcopy/devcopy.sh status` tries every production login from every development container and fails if one gets through.

## WhatsApp: the two numbers are shared (Owner decision 2026-12-29)

- At most **5 new people per number per day** from here (`DEV_NEW_CONTACT_CAP`). Production cannot count these in its own limit.
- WAHA sends every incoming message to both apps. This copy deletes messages of people who did not buy here within minutes and never marks
  a chat as read. The other way round, a tester's message that carries an order code leaves one row in production's inbox table
  (`waha_inbound`); production finds no such order and answers nothing.
- Anyone with the shared password can type any phone number at the checkout. Keep the password close.

## Install (operator)

Before: DNS `A` records for `admin.`, `play.`, `order.`, `api.` and `landing.<DEV_DOMAIN>` point at the VM.

```sh
sudo git clone https://github.com/AT-Putra/ebooktrivia /opt/ebooktrivia-dev      # its own checkout, so it can be ahead of production
echo 'DEV_DOMAIN=<DEV_DOMAIN>' | sudo install -m 600 /dev/stdin /etc/ebooktrivia/devcopy.env
sudo /opt/ebooktrivia-dev/infra/devcopy/devcopy.sh build
sudo /opt/ebooktrivia-dev/infra/devcopy/devcopy.sh install
```

`install` restarts one thing of production: Caddy, once, after checking the new configuration. Do it in a quiet hour: the restart takes about a
second, and some of the visitors who connect in that second get a connection error and must reload (rehearsal, 2026-12-29: 8 of 200 at ten a
second); `remove` restarts it once more. It adds the login `ebt_devsync` and the function `dev_export()` to production's database; no production container is restarted.

Then, once:

1. The console's first Owner account: `bootstrap-owner` as in [admin-access.md](admin-access.md), with the image `admin-cli:dev`,
   `--network dev-data:ip=10.89.61.13` (stop `dev-admin.service` first) and `--env-file /etc/ebooktrivia/devcopy/admin.env`.
2. Console: SMTP, the WAHA server and its two numbers, the Midtrans **sandbox** key, the shared password.
3. Midtrans **sandbox** dashboard, notification URL: `https://api.<DEV_DOMAIN>/api/v1/webhooks/midtrans`.
4. WAHA, both numbers: **add** a webhook, keeping the existing entries ([delivery.md](delivery.md) "Setting up the webhook"): URL
   `https://api.<DEV_DOMAIN>/api/v1/webhooks/waha`, events `message`, `message.ack`, `session.status`, HMAC key =
   `WAHA_WEBHOOK_HMAC_SECRET` of `/etc/ebooktrivia/devcopy/public.env`.

## Update, status, remove

- New version: `git pull` in `/opt/ebooktrivia-dev`, then `devcopy.sh build` (stops the copy) and `devcopy.sh install` (starts it). Try a release here before production gets it.
- `devcopy.sh status`: what runs, and the isolation proof.
- `devcopy.sh remove` takes it out of production completely (`--data` also deletes its data). Run it first if Caddy ever has trouble with these sites.
- Logs: `sudo journalctl SYSLOG_IDENTIFIER=dev-sync` (or `dev-public`, `dev-worker`, `dev-admin`).

Rehearse a change of `infra/devcopy` with `infra/verify/local/devcopy-sim.sh` on the local stack simulator before the VM gets it.
