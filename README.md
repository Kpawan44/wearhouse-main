# StockFlow ERP

Warehouse and stock management for multi-location inventory: goods receipt,
customer dispatch, inter-warehouse transfers, stock adjustments, an append-only
stock ledger and reporting.

Runs as a web app, a Windows desktop app and an Android app.

## Two ways to run it

**Local server (offline, multi-user).** A PC in the warehouse holds the
database; terminals talk to it over the local network. No internet needed, no
running cost, and the stock integrity rules are enforced by the database rather
than by app code. This is the recommended setup — see
**[server/README.md](server/README.md)**.

**Firebase (cloud).** The original setup. Needs internet and bills per read and
write.

Which one a build uses is decided at build time, and can be overridden per
device from the sign-in screen:

```bash
npm run build          # Firebase
npm run build:local    # local warehouse server
```

## Quick start

Needs [Node.js 22.5 or newer](https://nodejs.org).

```bash
npm install
npm run dev            # http://localhost:3000
```

For the local server:

```bash
npm --prefix server install
npm run build:local
npm run server              # http://localhost:4000
npm run server:init-admin
```

Full installation, data migration, backups and outside access are covered in
[server/README.md](server/README.md).

## Layout

| Path | What it is |
|---|---|
| `src/` | React app: views, handlers, stock logic |
| `src/data/` | Data layer — switches between Firebase and the local server |
| `src/utils/` | Stock transactions, idempotency, reconciliation, numbering |
| `server/` | Local warehouse server (Node + SQLite) |
| `electron/` | Windows desktop shell |
| `android/` | Capacitor Android project |
| `functions/` | Firebase Cloud Functions (cloud setup only) |
| `firestore.rules` | Firestore security rules (cloud setup only) |
| `scripts/` | Windows setup scripts: server install, Firebase migration, Cloudflare Tunnel |
| `templates/` | Excel templates for bulk-importing products and customers |

## Tests

```bash
npm run lint             # typecheck
npm run server:test      # server API, roles, concurrency, ledger immutability
npm run test:e2e         # full stack in a real browser
npm run test:workflows   # real warehouse jobs driven through the UI
npm run test:import      # bulk Excel import of catalogue and opening stock
```

The browser tests need `npm run build:local` first, plus Chrome and
`npm install --no-save playwright-core`. `test:workflows` is the one to run
before putting a change in front of the warehouse: it signs in, sets a first
PIN, raises a multi-line dispatch, gets refused for overselling, moves stock
between warehouses with a short receipt, opens every view, and then checks the
books reconcile.

## Roles

| | Super Admin | Store Operator | Viewer |
|---|---|---|---|
| View stock and reports | yes | yes | yes |
| GRN, dispatch, transfers | yes | yes | no |
| Adjustments, deletions | yes | no | no |
| Manage operators | yes | no | no |

On the local server these are enforced server-side. On Firebase they are
enforced by `firestore.rules`.
