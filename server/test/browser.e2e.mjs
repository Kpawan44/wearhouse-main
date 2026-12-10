/**
 * Full-stack check: a real browser loading the built app from the local server.
 *
 * Proves the chain the unit tests cannot: the app boots against the local
 * backend, signs in with a PIN, receives the initial snapshot, renders live
 * stock, and picks up a change pushed over the WebSocket without a reload.
 *
 * Run from the repo root:
 *   VITE_BACKEND=local npx vite build
 *   node server/test/browser.e2e.mjs
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const PORT = 4222;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_PIN = 'warehouse-boss-2026';

// playwright-core drives a Chrome that is already on the machine; it downloads
// no browser of its own. Kept out of package.json so a warehouse install does
// not pull test tooling it will never run.
let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  console.error(
    'This test needs playwright-core and a local Chrome.\n\n' +
      '  npm install --no-save playwright-core\n\n' +
      'Set CHROME_PATH if Chrome is not at the default location.'
  );
  process.exit(1);
}

const CHROME_PATH =
  process.env.CHROME_PATH ||
  (process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : '/usr/bin/google-chrome');

const dataDir = mkdtempSync(join(tmpdir(), 'stockflow-e2e-'));
let server;
let browser;
const failures = [];

function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

async function api(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

try {
  server = spawn(process.execPath, ['server/src/index.js'], {
    cwd: resolve(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      STOCKFLOW_DB: join(dataDir, 'e2e.db')
    },
    stdio: 'ignore'
  });

  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }

  // Seed: admin, a warehouse, a product and some stock.
  await api('/api/auth/bootstrap', {
    method: 'POST',
    body: { name: 'Pawan Kumar', username: 'pawan', pin: ADMIN_PIN, warehouseId: 'WH-MUM' }
  });
  const token = (
    await api('/api/auth/login', { method: 'POST', body: { username: 'pawan', pin: ADMIN_PIN } })
  ).body.token;

  await api('/api/collections/warehouses/WH-MUM', {
    method: 'PUT', token,
    body: { data: { code: 'WH-MUM', name: 'Central Warehouse', city: 'Mumbai', status: 'Active', isPrimary: true } }
  });
  await api('/api/collections/products/PRD-HEX', {
    method: 'PUT', token,
    body: { data: { itemCode: 'PRD-HEX', name: 'Hex Head Screw M6', barcode: 'BAR-HEX', unit: 'Pcs', minStock: 10 } }
  });
  await api('/api/stock/inward', {
    method: 'POST', token,
    body: {
      barcode: 'BAR-HEX',
      inward: {
        grnNumber: 'GRN-5001', date: new Date().toISOString().slice(0, 10),
        supplierId: 'SPL-1', supplierName: 'Acme Fasteners', invoiceNumber: 'INV-77',
        itemCode: 'PRD-HEX', itemName: 'Hex Head Screw M6',
        warehouseId: 'WH-MUM', warehouseName: 'Central Warehouse',
        qty: 275, batchNumber: 'B-1', rate: 12, gst: 18, remarks: ''
      }
    }
  });

  browser = await chromium.launch({
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();

  const consoleErrors = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => consoleErrors.push(`pageerror: ${err.message}`));

  console.log('\nLoading the app from the local server...');
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);

  check('app served by the local server renders', (await page.title()).length > 0);

  const signInVisible = await page.locator('text=Terminal Authorization').count();
  check('sign-in screen is shown', signInVisible > 0);

  const serverBox = await page.locator('input[placeholder="http://192.168.1.50:4000"]').count();
  check('warehouse server address field is present in local mode', serverBox === 1);

  // Sign in with username + PIN.
  await page.locator('input[type="text"]').first().fill('pawan');
  await page.locator('input[type="password"]').first().fill(ADMIN_PIN);
  await page.locator('button[type="submit"]').click();

  await page.waitForTimeout(3000);

  const stillOnLogin = await page.locator('text=Terminal Authorization').count();
  check('sign-in with a PIN succeeds', stillOnLogin === 0,
    stillOnLogin > 0 ? `page errors: ${consoleErrors.slice(0, 3).join(' | ')}` : '');

  const bodyText = await page.locator('body').innerText();
  check('the signed-in operator name appears', /Pawan Kumar/i.test(bodyText));
  check('stock synced from the server is displayed', bodyText.includes('275'),
    'expected the seeded quantity 275 somewhere on screen');

  // The dashboard only names products when they fall below safety stock, so
  // check the synced mirror rather than the rendered text.
  const mirror = await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('stockflow_local_mirror') || '{}');
    return Object.fromEntries(
      Object.entries(raw).map(([name, docs]) => [name, Object.keys(docs).length])
    );
  });
  check('product master synced to the terminal', mirror.products === 1, JSON.stringify(mirror));
  check('warehouse master synced to the terminal', mirror.warehouses === 1);
  check('stock ledger synced to the terminal', mirror.movements >= 1);
  check('audit trail synced to the terminal', mirror.auditLogs >= 1);

  // The cached mirror is what makes the terminal usable with the server down.
  const cachedOffline = await page.evaluate(() =>
    !!localStorage.getItem('stockflow_local_mirror') && !!localStorage.getItem('stockflow_local_seq')
  );
  check('mirror is cached for offline start-up', cachedOffline);

  // A change made elsewhere must arrive over the WebSocket, with no reload.
  console.log('\nPushing a change from another client...');
  await api('/api/stock/inward', {
    method: 'POST', token,
    body: {
      barcode: 'BAR-HEX',
      inward: {
        grnNumber: 'GRN-5002', date: new Date().toISOString().slice(0, 10),
        supplierId: 'SPL-1', supplierName: 'Acme Fasteners', invoiceNumber: 'INV-78',
        itemCode: 'PRD-HEX', itemName: 'Hex Head Screw M6',
        warehouseId: 'WH-MUM', warehouseName: 'Central Warehouse',
        qty: 25, batchNumber: 'B-2', rate: 12, gst: 18, remarks: ''
      }
    }
  });

  let livePushed = false;
  for (let i = 0; i < 25; i++) {
    await page.waitForTimeout(400);
    const text = await page.locator('body').innerText();
    if (text.includes('300')) {
      livePushed = true;
      break;
    }
  }
  check('a change from another terminal arrives live, without a reload', livePushed,
    'expected the balance to become 300 (275 + 25)');

  const realErrors = consoleErrors.filter(
    e => !/favicon|Download the React DevTools|net::ERR_/i.test(e)
  );
  check('no unexpected console errors', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
} catch (err) {
  console.error('\nHarness error:', err);
  failures.push(`harness: ${err.message}`);
} finally {
  await browser?.close().catch(() => {});
  server?.kill();
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {}
}

console.log('');
if (failures.length === 0) {
  console.log('All end-to-end checks passed.');
  process.exit(0);
} else {
  console.log(`${failures.length} check(s) failed: ${failures.join(', ')}`);
  process.exit(1);
}
