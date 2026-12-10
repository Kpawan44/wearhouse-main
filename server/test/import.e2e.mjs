/**
 * Bulk import tests.
 *
 * Starting a warehouse fresh means loading the catalogue from a spreadsheet,
 * so this is the path the whole first day depends on. It drives the real
 * Import Excel/CSV flow in a browser against the local server and checks that
 * products, opening stock and the matching ledger entries all land.
 *
 * From the repo root:
 *   npm run build:local
 *   node server/test/import.e2e.mjs
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  console.error('This test needs playwright-core and a local Chrome.\n\n  npm install --no-save playwright-core\n');
  process.exit(1);
}

const CHROME_PATH =
  process.env.CHROME_PATH ||
  (process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : '/usr/bin/google-chrome');

const ROOT = resolve(import.meta.dirname, '..', '..');
const PRODUCT_TEMPLATE = join(ROOT, 'templates', 'StockFlow-Product-Import-Template.xlsx');
const CUSTOMER_TEMPLATE = join(ROOT, 'templates', 'StockFlow-Customer-Import-Template.xlsx');

const PORT = 4522;
const BASE = `http://127.0.0.1:${PORT}`;
const PIN = 'warehouse-boss-2026';

const dataDir = mkdtempSync(join(tmpdir(), 'stockflow-import-'));
let server;
let browser;
const failures = [];
let token;

function check(label, condition, detail = '') {
  if (condition) console.log(`  PASS  ${label}`);
  else {
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

try {
  for (const file of [PRODUCT_TEMPLATE, CUSTOMER_TEMPLATE]) {
    if (!existsSync(file)) {
      console.error(`Missing template: ${file}`);
      process.exit(1);
    }
  }

  server = spawn(process.execPath, ['server/src/index.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), STOCKFLOW_DB: join(dataDir, 'imp.db') },
    stdio: 'ignore'
  });
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }

  await api('/api/auth/bootstrap', {
    method: 'POST',
    body: { name: 'Pawan Kumar', username: 'pawan', pin: PIN, warehouseId: 'WH-MUM' }
  });
  token = (await api('/api/auth/login', { method: 'POST', body: { username: 'pawan', pin: PIN } })).body.token;

  // Only a warehouse is created up front. Everything else comes from the
  // spreadsheets, exactly as it would on a fresh install.
  await api('/api/collections/warehouses/WH-MUM', {
    method: 'PUT',
    body: { data: { code: 'WH-MUM', name: 'Central Warehouse (Mumbai)', city: 'Mumbai', state: 'Maharashtra', status: 'Active', isPrimary: true, phone: '+91 98200 12345', contactPerson: 'Rajesh' } }
  });

  browser = await chromium.launch({ executablePath: CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const consoleErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push(`pageerror: ${e.message}`));
  page.on('dialog', d => d.accept().catch(() => {}));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  await page.locator('input[type="text"]').first().fill('pawan');
  await page.locator('input[type="password"]').first().fill(PIN);
  await page.locator('button:has-text("Access Warehouse Terminal")').first().click();
  await page.waitForTimeout(3000);

  /* ------------------------------------------------------------- products */

  console.log('\nImporting the product catalogue from the template');
  await page.locator('button:has-text("Products Catalog")').first().click();
  await page.waitForTimeout(1500);
  await page.locator('button:has-text("Import Excel/CSV")').first().click();
  await page.waitForTimeout(1000);
  await page.locator('input[type="file"]').first().setInputFiles(PRODUCT_TEMPLATE);
  await page.waitForTimeout(3000);

  const confirm = page.locator('button').filter({ hasText: /^Import\s+\d+\s+Item/i }).first();
  check('the template is accepted with no validation errors', (await confirm.count()) === 1,
    (await page.locator('body').innerText()).slice(0, 300));

  if (await confirm.count()) {
    await confirm.click();
    await page.waitForTimeout(5000);
  }

  const products = (await api('/api/collections/products')).body.docs;
  check('every row became a product', products.length === 3, `got ${products.length}`);
  check('SKUs come through unchanged',
    ['PRD-HEX-M6', 'PRD-WOD-M4', 'PRD-SOC-M8'].every(c => products.some(p => p.itemCode === c)),
    products.map(p => p.itemCode).join(','));

  const hex = products.find(p => p.itemCode === 'PRD-HEX-M6');
  check('rates and tax come through', hex?.purchaseRate === 12 && hex?.sellingRate === 18 && hex?.gst === 18,
    JSON.stringify({ purchaseRate: hex?.purchaseRate, sellingRate: hex?.sellingRate, gst: hex?.gst }));
  check('the HSN code comes through', hex?.hsnCode === '73181500', String(hex?.hsnCode));

  const stocks = (await api('/api/collections/stocks')).body.docs;
  check('opening stock is created where the sheet gave a quantity',
    stocks.find(s => s.itemCode === 'PRD-HEX-M6')?.availableQty === 800 &&
      stocks.find(s => s.itemCode === 'PRD-WOD-M4')?.availableQty === 1200,
    stocks.map(s => `${s.itemCode}=${s.availableQty}`).join(' '));
  check('a row with no opening quantity creates no stock row',
    !stocks.some(s => s.itemCode === 'PRD-SOC-M8'));

  const movements = (await api('/api/collections/movements')).body.docs;
  const opening = movements.filter(m => m.transactionType === 'Opening Stock');
  check('opening stock is explained by a ledger entry', opening.length === 2, `got ${opening.length}`);

  /* ------------------------------------------------------------ customers */

  console.log('\nImporting the customer list from the template');
  await page.locator('button:has-text("Customer Master")').first().click();
  await page.waitForTimeout(1500);
  await page.locator('button:has-text("Import Excel/CSV")').first().click();
  await page.waitForTimeout(1000);
  await page.locator('input[type="file"]').first().setInputFiles(CUSTOMER_TEMPLATE);
  await page.waitForTimeout(3000);

  const confirmCust = page.locator('button').filter({ hasText: /^Import\s+\d+/i }).first();
  if (await confirmCust.count()) {
    await confirmCust.click();
    await page.waitForTimeout(4000);
  }
  const customers = (await api('/api/collections/customers')).body.docs;
  check('customers are imported', customers.length === 2, `got ${customers.length}`);
  check('customer details come through',
    customers.some(c => /Reliance/i.test(c.name) && /27CCCCC3333C3Z3/.test(c.gstNumber || '')),
    JSON.stringify(customers.map(c => c.name)));

  /* -------------------------------------------------------- books balance */

  console.log('\nChecking the books after a fresh load');
  const reconcile = (await api('/api/stock/reconcile')).body;
  check('a freshly imported warehouse reconciles exactly',
    reconcile.discrepancies.length === 0,
    JSON.stringify(reconcile.discrepancies).slice(0, 300));

  const realErrors = consoleErrors.filter(e => !/favicon|DevTools|net::ERR_/i.test(e));
  check('no console errors during import', realErrors.length === 0, realErrors.slice(0, 2).join(' | '));
} catch (err) {
  console.error('\nHarness error:', err);
  failures.push(`harness: ${err.message}`);
} finally {
  await browser?.close().catch(() => {});
  server?.kill();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
}

console.log('');
if (failures.length === 0) {
  console.log('All import checks passed.');
  process.exit(0);
} else {
  console.log(`${failures.length} check(s) failed:`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
