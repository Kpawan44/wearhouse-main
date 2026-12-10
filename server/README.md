# StockFlow local server

Runs on a PC in the warehouse and holds the authoritative stock database. All
terminals — the Windows desktop app, the Android APK, and any browser on the
network — talk to it.

**No internet connection is needed for day-to-day work.** Access from outside
the factory is added separately, over a free Cloudflare Tunnel, and the
warehouse keeps working whether or not that tunnel is up.

---

## Why this is not Firebase

| | Firebase (before) | Local server (now) |
|---|---|---|
| Running cost | Per read, write and GB stored | None |
| Works with no internet | No | Yes, entirely |
| Two terminals dispatching the same stock | Could oversell | Cannot: writers are serialised |
| Stock ledger | App code was asked not to edit it | Database refuses `UPDATE` and `DELETE` |
| Stock balances | Any client could overwrite them | Only a GRN, dispatch, transfer or adjustment can move them |
| Operator PINs | Stored in plaintext | scrypt hash with a per-user salt |
| Where your data lives | Google | The warehouse PC, plus your backups |

---

## Installing on the warehouse PC

You need [Node.js 22.5 or newer](https://nodejs.org) — take the LTS build.

There is nothing else to install. The server has no native dependencies:
SQLite comes from Node itself, so `npm install` cannot fail for want of build
tools, and there are no package install scripts to approve.

Open PowerShell **as administrator** in the project folder and run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows-server.ps1
```

That one command installs dependencies, builds the app, opens port 4000 to the
local network only, and registers two scheduled tasks:

- **StockFlow Server** — starts at boot as SYSTEM and restarts if it ever
  stops, so nobody has to be signed in for the warehouse to work.
- **StockFlow Backup** — a verified backup every night at 01:30, keeping 30.

Then create the first administrator:

```powershell
npm run server:init-admin
```

The script prints the addresses terminals should use, for example
`http://192.168.1.50:4000`.

> Give the server PC a fixed address, either in the router's DHCP reservations
> or as a static IP. If its address changes, every terminal has to be
> re-pointed.

### Running it by hand instead

```bash
npm --prefix server install
npm run build:local        # build the app for the local server, not Firebase
npm run server             # starts on http://localhost:4000
```

`npm run build` (without `:local`) still builds the Firebase version. The two
can be switched per device from the sign-in screen, which is useful while you
are migrating.

---

## Starting fresh

If you are not bringing the old data across, there is nothing to migrate — the
server starts with an empty database and the app no longer seeds demo stock.
Set it up in this order:

1. **Create your operators.** `npm run server:init-admin`, once per person.
   Everyone except you should be a Store Operator or Viewer.
2. **Create your warehouses** in Warehouses Master. Mark your main one as
   primary. Do this before importing stock, since the import matches the
   warehouse by code or name.
3. **Import the product catalogue.** Products Catalog > Import Excel/CSV, using
   `templates/StockFlow-Product-Import-Template.xlsx`. Fill in Opening
   Quantity and Store Location to bring your counted stock in at the same time:
   each one is written with a matching ledger entry, so the books balance from
   the first day.
4. **Import your customers** the same way, from
   `templates/StockFlow-Customer-Import-Template.xlsx`.
5. **Add your suppliers** in the app — there is no import for those.
6. **Check it:** `curl http://localhost:4000/api/stock/reconcile` should report
   no discrepancies.

Two limits of the product import worth knowing: minimum and maximum stock
levels are not read from the sheet (everything arrives at min 10, max 100), and
barcodes are generated rather than taken from your sheet. Correct both in the
app afterwards for the items where they matter.

Once this is done, lock down the old Firebase project — see the warning at the
end of this section.

## Bringing your Firebase data across

Run this **before** deploying the tightened `firestore.rules`, from a machine
with internet access. One guided command does the whole sequence — dependency
install, dry run, your go-ahead, the import, and a reconciliation check:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\migrate-from-firebase.ps1
```

It backs up any existing local database first, and stops rather than importing
if the dry run looks wrong.

The underlying steps, if you would rather run them yourself:

```bash
npm --prefix server install --include=dev     # the Firebase SDK, for reading
node server/src/migrate-firebase.js           # dry run — reports, writes nothing
node server/src/migrate-firebase.js --write   # imports
```

What it does:

- Masters, documents and the full stock ledger come across as they are.
- **Stock balances are rebuilt from the ledger**, not copied, so any drift that
  built up under the old backend is corrected on the way in. Rows that cannot
  satisfy the new constraints are listed and skipped rather than forced
  through — re-count those items and enter them with a stock adjustment.
- **PINs are not carried over.** The old ones were stored in plaintext in a
  world-readable collection, so they are treated as compromised. Every operator
  gets a fresh one-time PIN, printed once at the end of the run, and must set
  their own on first sign-in.

Afterwards, check the books agree:

```bash
curl http://localhost:4000/api/stock/reconcile
```

`discrepancies: []` means every balance matches the ledger.

### Close the old cloud database

This matters whether or not you migrate. Until you act, the old Firestore
project is still readable and writable by anyone who knows the project ID,
which is in the published source, and it still holds your stock history and
your operators' old plaintext PINs.

Deploy the tightened rules:

```bash
firebase deploy --only firestore:rules
```

If you are abandoning Firebase altogether, go further and delete the data, or
the whole project, in the Firebase console. An abandoned database nobody is
watching is worse than a live one.

---

## Connecting the terminals

### Any browser on the network

Open `http://<server-ip>:4000`. Nothing to install. On Android or iPhone, use
"Add to Home screen" and it behaves like an app.

### Windows desktop app

```bash
npm run build:local
npm run build:exe
```

Running on the server PC itself, it finds the server automatically. On another
PC, either set `STOCKFLOW_SERVER=http://192.168.1.50:4000` or type the address
at the bottom of the sign-in screen once.

If the server cannot be reached the app still opens, using the data already
stored on that PC, and says so.

### Android APK

```bash
npm run build:local
npm run android:sync
npm run android:open     # then Build > Build APK in Android Studio
```

Each device needs the server address typed once on the sign-in screen. The app
is allowed to use plain HTTP to the LAN server
(`android/app/src/main/res/xml/network_security_config.xml`) because a server on
a private network has no public name and so cannot hold a TLS certificate. That
traffic never leaves the warehouse.

---

## Reaching it from outside the factory

A Cloudflare Tunnel publishes the server on a subdomain of `growupsocials.in`
with no fixed IP, no port forwarding, no router changes and no monthly cost. It
makes an outbound connection from the warehouse PC, so nothing has to be opened
to the internet.

One guided command sets it all up — tunnel, DNS, config, service, and the
server's allowed-origins setting:

```powershell
winget install --id Cloudflare.cloudflared
powershell -ExecutionPolicy Bypass -File scripts\setup-cloudflare-tunnel.ps1 -Hostname stock.growupsocials.in
```

It pauses once so you can authorise the machine in a browser, verifies the
hostname from the outside when it is done, and finishes by walking you through
the Access step below.

<details>
<summary>The manual steps, if you prefer</summary>

1. Install `cloudflared` on the warehouse PC:
   <https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/>

2. Sign in and create the tunnel:

   ```powershell
   cloudflared tunnel login
   cloudflared tunnel create stockflow
   cloudflared tunnel route dns stockflow stock.growupsocials.in
   ```

3. Point it at the server. Create `C:\Users\<you>\.cloudflared\config.yml`:

   ```yaml
   tunnel: stockflow
   credentials-file: C:\Users\<you>\.cloudflared\<tunnel-id>.json

   ingress:
     - hostname: stock.growupsocials.in
       service: http://localhost:4000
     - service: http_status:404
   ```

4. Install it as a service so it comes back after a reboot:

   ```powershell
   cloudflared service install
   ```

`https://stock.growupsocials.in` now reaches the warehouse server, with HTTPS
handled by Cloudflare.

Note that the Windows service runs as SYSTEM, which has its own profile
directory: `config.yml` and the tunnel credentials have to exist under
`C:\Windows\System32\config\systemprofile\.cloudflared\` as well as under
your own profile. A service that starts and then cannot find its tunnel is
almost always this. The script handles both locations.

</details>

### Before you expose it

- **Add Cloudflare Access** in the Zero Trust dashboard, so only email
  addresses you list can even load the page. On the free plan this covers up to
  50 users. Without it, anyone with the address reaches your sign-in screen.
- Add the hostname to the server's allowed origins, otherwise browser requests
  from it are refused:

  ```powershell
  [Environment]::SetEnvironmentVariable("STOCKFLOW_ALLOWED_ORIGINS", "https://stock.growupsocials.in", "Machine")
  ```

  Then restart the StockFlow Server task. The Android and desktop apps are
  unaffected by this setting.

---

## Backups

The nightly task writes to `server\backups`. Each file is a complete database
and is verified after writing — a backup nobody has opened is a guess.

```powershell
node server\src\backup.js --out D:\StockflowBackups --keep 60
```

**Put at least one copy somewhere that is not this PC.** A warehouse PC is a
single point of failure: one failed disk and the stock history is gone.
A USB drive, a network share, or a folder that a cloud client syncs all work,
because these are ordinary files.

To restore: stop the StockFlow Server task, copy a backup over
`server\data\stockflow.db`, delete any `-wal` and `-shm` files beside it, and
start the task again.

---

## Day-to-day

| Task | Command |
|---|---|
| Is it running? | `curl http://localhost:4000/api/health` |
| Do the books agree? | `curl http://localhost:4000/api/stock/reconcile` |
| Add an operator | `npm run server:init-admin` |
| Back up now | `npm run server:backup` |
| Restart it | `Restart-ScheduledTask -TaskName "StockFlow Server"` |
| Run the tests | `npm run server:test` |
| Check the app end to end | `npm run test:workflows` |

### Roles

| | Super Admin | Store Operator | Viewer |
|---|---|---|---|
| View stock and reports | yes | yes | yes |
| GRN, dispatch, transfers | yes | yes | no |
| Stock adjustments, deletions | yes | no | no |
| Manage operators | yes | no | no |

Roles are enforced on the server, so they hold regardless of what any terminal
sends.

### Troubleshooting

**A terminal cannot reach the server.** Check the server PC is on and
`http://localhost:4000/api/health` answers there. Then check both are on the
same network, and that the firewall rule exists — if the PC moved from a
"private" to a "public" network, Windows blocks the port.

**"Your session has expired."** Sessions last 12 hours. Sign in again.

**A terminal shows stale numbers.** It is working from its cached copy because
it cannot reach the server. It reconnects by itself and catches up on exactly
what it missed.

**The server PC was replaced.** Restore a backup to
`server\data\stockflow.db`, run the installer, and re-point the terminals.
Terminals detect that the database changed underneath them and reload in full
rather than merging against a history that no longer matches.

---

## How it works

```
  Terminals                     Warehouse PC
  ---------                     ------------
  Desktop app  ---\
  Android APK  ----+--- HTTP ---> Express  ---> SQLite (WAL)
  LAN browser  ---/      +------- WebSocket     stockflow.db
                                                     |
                                              nightly backup
```

- **Reads** are served from a mirror held on each terminal, so the UI is
  instant and survives losing the network.
- **Writes** go to the server, which applies them inside one SQLite
  transaction, appends to the ledger and records a change entry.
- **Live updates** are pushed over the WebSocket. Each change carries a
  sequence number, so a terminal that was offline asks for everything after the
  last number it saw and gets exactly what it missed, in order, once. If the
  gap is too old to replay, the server tells it to reload in full rather than
  let it carry on with a mirror quietly missing transactions.

### Files

| Path | What it is |
|---|---|
| `src/index.js` | HTTP API and static hosting of the app |
| `src/db.js` | Schema, constraints, change log |
| `src/auth.js` | PIN hashing, sessions, roles, lockout |
| `src/stock.js` | Every stock operation, one transaction each |
| `src/docs.js` | Generic document store |
| `src/realtime.js` | WebSocket push and catch-up |
| `src/migrate-firebase.js` | One-off import from Firebase |
| `src/backup.js` | Verified backup and pruning |
| `test/api.test.js` | API and concurrency tests |
| `test/browser.e2e.mjs` | Full-stack test in a real browser |
| `test/workflows.e2e.mjs` | Warehouse jobs driven through the real UI |
