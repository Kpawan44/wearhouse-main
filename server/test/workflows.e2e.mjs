/**
 * Workflow tests: the real UI, driven in a real browser, against the local
 * server.
 *
 * These go beyond "does it render". They walk the jobs an operator actually
 * does — sign in, set a first PIN, raise a multi-line dispatch, get refused for
 * overselling, move stock between warehouses — and then check the server's
 * books agree. This is the test to run before putting the app in front of the
 * warehouse.
 *
 * From the repo root:
 *   npm run build:local
 *   node server/test/workflows.e2e.mjs
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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

const PORT = 4488;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_PIN = 'warehouse-boss-2026';
const DELHI_TEMP_PIN = 'delhi-temp-2026';
const DELHI_OWN_PIN = 'delhi-own-pin-99';

const dataDir = mkdtempSync(join(tmpdir(), 'stockflow-wf-'));
let server;
let browser;
const failures = [];
let adminToken;

function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(label);
  }
}

async function api(path, { method = 'GET', body, token = adminToken } = {}) {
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

const stockOf = async (warehouse, sku) =>
  (await api(`/api/collections/stocks/${warehouse}_${sku}`)).body?.doc;

async function seed() {
  await api('/api/auth/bootstrap', {
    method: 'POST', token: null,
    body: { name: 'Pawan Kumar', username: 'pawan', pin: ADMIN_PIN, warehouseId: 'WH-MUM' }
  });
  adminToken = (
    await api('/api/auth/login', { method: 'POST', token: null, body: { username: 'pawan', pin: ADMIN_PIN } })
  ).body.token;

  for (const [id, data] of [
    ['WH-MUM', { code: 'WH-MUM', name: 'Central Warehouse (Mumbai)', city: 'Mumbai', state: 'Maharashtra', status: 'Active', isPrimary: true, phone: '+91 98200 12345', contactPerson: 'Rajesh' }],
    ['WH-DEL', { code: 'WH-DEL', name: 'Regional Hub (Delhi)', city: 'Delhi', state: 'Delhi', status: 'Active', phone: '+91 98110 54321', contactPerson: 'Vikram' }]
  ]) await api(`/api/collections/warehouses/${id}`, { method: 'PUT', body: { data } });

  for (const [id, data] of [
    ['PRD-HEX', { itemCode: 'PRD-HEX', name: 'Hex Head Screw M6x20', barcode: 'BAR-HEX', unit: 'Pcs', minStock: 50, maxStock: 5000, gst: 18, purchaseRate: 12, sellingRate: 18, category: 'Fasteners', brand: 'Apex' }],
    ['PRD-WOD', { itemCode: 'PRD-WOD', name: 'Wood Screw M4x35', barcode: 'BAR-WOD', unit: 'Pcs', minStock: 100, maxStock: 8000, gst: 18, purchaseRate: 4, sellingRate: 8, category: 'Fasteners', brand: 'FastenPro' }]
  ]) await api(`/api/collections/products/${id}`, { method: 'PUT', body: { data } });

  await api('/api/collections/customers/CST-REL', {
    method: 'PUT',
    body: { data: { name: 'Reliance Retail', phone: '+91 93333 44444', address: 'Navi Mumbai', gstNumber: '27CCCCC3333C3Z3', contactPerson: 'Logistics' } }
  });
  await api('/api/collections/suppliers/SPL-GLB', {
    method: 'PUT',
    body: { data: { name: 'Global Fasteners', phone: '+91 91111 22222', contactPerson: 'Nitin', address: 'BKC Mumbai' } }
  });

  for (const [wh, whName, sku, name, qty] of [
    ['WH-MUM', 'Central Warehouse (Mumbai)', 'PRD-HEX', 'Hex Head Screw M6x20', 800],
    ['WH-MUM', 'Central Warehouse (Mumbai)', 'PRD-WOD', 'Wood Screw M4x35', 1200],
    ['WH-DEL', 'Regional Hub (Delhi)', 'PRD-HEX', 'Hex Head Screw M6x20', 300],
    ['WH-DEL', 'Regional Hub (Delhi)', 'PRD-WOD', 'Wood Screw M4x35', 450]
  ]) await api('/api/stock/inward', {
      method: 'POST',
      body: {
        barcode: `BAR-${sku.slice(4)}`,
        inward: { grnNumber: `GRN-${wh}-${sku}`, date: '2026-12-10', supplierId: 'SPL-GLB', supplierName: 'Global Fasteners', invoiceNumber: 'INV-1', itemCode: sku, itemName: name, warehouseId: wh, warehouseName: whName, qty, batchNumber: 'B1', rate: 10, gst: 18, remarks: '' }
      }
    });

  await api('/api/users', {
    method: 'POST',
    body: { name: 'Vikram Singh', username: 'vikram', role: 'Store Operator', warehouseId: 'WH-DEL', pin: DELHI_TEMP_PIN }
  });
}

/**
 * Signs out through the UI, so the next sign-in starts from the login screen.
 * Also exercises the sign-out path itself.
 */
async function signOut(page) {
  const button = page.locator('button:has-text("Disconnect Terminal")').first();
  if (await button.count()) {
    await button.click();
    await page.waitForTimeout(2500);
  }
  // Whatever the UI did, make sure no session survives into the next sign-in.
  await page.evaluate(() => {
    localStorage.removeItem('stockflow_local_token');
    localStorage.removeItem('stockflow_local_user');
    sessionStorage.removeItem('stockflow_local_session');
  });
}

/** Signs in through the UI. Returns the page text afterwards. */
async function signIn(page, username, pin) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  await page.locator('input[type="text"]').first().fill(username);
  await page.locator('input[type="password"]').first().fill(pin);
  await page.locator('button:has-text("Access Warehouse Terminal")').first().click();
  await page.waitForTimeout(3000);
  return page.locator('body').innerText();
}

async function openView(page, label) {
  await page.locator(`button:has-text("${label}")`).first().click({ timeout: 10000 });
  await page.waitForTimeout(1500);
}

try {
  server = spawn(process.execPath, ['server/src/index.js'], {
    cwd: resolve(import.meta.dirname, '..', '..'),
    env: { ...process.env, PORT: String(PORT), STOCKFLOW_DB: join(dataDir, 'wf.db') },
    stdio: 'ignore'
  });
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }

  await seed();

  browser = await chromium.launch({
    executablePath: CHROME_PATH,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.on('dialog', d => d.accept().catch(() => {}));
  let consoleErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push(`pageerror: ${e.message}`));
  const realErrors = () => consoleErrors.filter(e => !/favicon|DevTools|net::ERR_/i.test(e));

  /* ------------------------------------------------ first sign-in and PIN */

  console.log('\nFirst sign-in by a new operator');
  let body = await signIn(page, 'vikram', DELHI_TEMP_PIN);
  check('a new operator is made to replace the admin-set PIN', /Choose your own PIN/.test(body));

  await page.locator('input[placeholder="New PIN (at least 6 characters)"]').fill(DELHI_OWN_PIN);
  await page.locator('input[placeholder="Confirm new PIN"]').fill(DELHI_OWN_PIN);
  await page.locator('button:has-text("Set my PIN and sign in")').click();
  await page.waitForTimeout(4000);

  body = await page.locator('body').innerText();
  check('setting a new PIN signs the operator in', !/Terminal Authorization|Choose your own PIN/.test(body));
  check('the operator lands at their own warehouse', /Delhi/i.test(body), body.slice(0, 160));

  const oldPinRejected = await api('/api/auth/login', {
    method: 'POST', token: null, body: { username: 'vikram', pin: DELHI_TEMP_PIN }
  });
  check('the old admin-set PIN stops working', oldPinRejected.status === 401);

  /* ------------------------------------------------------ multi-line dispatch */

  console.log('\nRaising a dispatch with the same SKU on two lines');
  consoleErrors = [];
  await openView(page, 'Customer Dispatches');
  await page.locator('button:has-text("New Customer Dispatch")').first().click();
  await page.waitForTimeout(1200);

  const before = await stockOf('WH-DEL', 'PRD-HEX');

  // Customer, then two line items carrying the same SKU — the case that used
  // to collapse into one posting because both lines shared an idempotency key.
  await page.locator('select').filter({ hasText: 'Select Customer Profile' }).first()
    .selectOption({ label: 'Reliance Retail (27CCCCC3333C3Z3)' });
  await page.waitForTimeout(400);

  const skuSelects = () => page.locator('select').filter({ hasText: 'Select Product SKU' });
  const qtyBoxes = () => page.locator('input[placeholder="Qty (numbers only)"]');

  await skuSelects().first().selectOption({ label: 'Hex Head Screw M6x20 [PRD-HEX]' });
  await qtyBoxes().first().fill('40');

  await page.locator('button:has-text("Add Item Row")').first().click();
  await page.waitForTimeout(600);

  await skuSelects().last().selectOption({ label: 'Hex Head Screw M6x20 [PRD-HEX]' });
  await qtyBoxes().last().fill('25');
  await page.waitForTimeout(400);

  await page.locator('button:has-text("Release & Dispatch")').first().click();
  await page.waitForTimeout(4000);

  const after = await stockOf('WH-DEL', 'PRD-HEX');
  check(
    'both lines of the same SKU are deducted (40 + 25)',
    after && before && Math.abs((before.availableQty - after.availableQty) - 65) < 0.0001,
    `before ${before?.availableQty}, after ${after?.availableQty}`
  );

  const outwards = (await api('/api/collections/outwards')).body.docs;
  const hexLines = outwards.filter(o => o.itemCode === 'PRD-HEX');
  check('two separate dispatch lines are recorded', hexLines.length === 2, `got ${hexLines.length}`);
  check(
    'the two lines share one voucher number',
    hexLines.length === 2 && hexLines[0].dispatchNumber === hexLines[1].dispatchNumber,
    hexLines.map(l => l.dispatchNumber).join(' vs ')
  );
  check(
    'each line carries its own line id',
    hexLines.length === 2 && hexLines[0].lineId !== hexLines[1].lineId,
    hexLines.map(l => l.lineId).join(' vs ')
  );

  const ledger = (await api('/api/collections/movements')).body.docs
    .filter(m => m.transactionType === 'Outward (Dispatch)');
  check('the ledger has an entry per line', ledger.length === 2, `got ${ledger.length}`);
  check('no console errors while dispatching', realErrors().length === 0, realErrors().slice(0, 2).join(' | '));

  /* ----------------------------------------------------------- overselling */

  console.log('\nTrying to dispatch more than is on the shelf');
  consoleErrors = [];
  await page.locator('button:has-text("New Customer Dispatch")').first().click();
  await page.waitForTimeout(1200);

  await page.locator('select').filter({ hasText: 'Select Customer Profile' }).first()
    .selectOption({ label: 'Reliance Retail (27CCCCC3333C3Z3)' });
  await skuSelects().first().selectOption({ label: 'Hex Head Screw M6x20 [PRD-HEX]' });
  await page.locator('input[placeholder="Qty (numbers only)"]').first().fill('999999');
  await page.locator('button:has-text("Release & Dispatch")').first().click();
  await page.waitForTimeout(2500);

  const afterOversell = await stockOf('WH-DEL', 'PRD-HEX');
  const screen = await page.locator('body').innerText();
  check(
    'an oversell is refused before anything is written',
    afterOversell.availableQty === after.availableQty,
    `stock moved from ${after.availableQty} to ${afterOversell.availableQty}`
  );
  check(
    'the operator is told why, in stock terms',
    /NEGATIVE SALES BLOCK|only has|exceed/i.test(screen),
    screen.slice(0, 200)
  );

  // Leave the form so the next step starts clean.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);

  /* ------------------------------------------------------- transfer, as admin */

  console.log('\nMoving stock between warehouses');
  consoleErrors = [];

  await signOut(page);
  body = await signIn(page, 'pawan', ADMIN_PIN);
  check('signing out and back in as the administrator works',
    !/Terminal Authorization/.test(body), body.slice(0, 160));
  check('the administrator sees the primary warehouse', /Mumbai|Central/i.test(body));

  const mumBefore = await stockOf('WH-MUM', 'PRD-WOD');

  // The transfer lifecycle is driven through the API here: the UI path for it
  // spans several screens and states, and what matters for this check is that
  // the stock buckets move correctly end to end.
  await api('/api/collections/transfers/TRF-WF-1', {
    method: 'PUT',
    body: {
      data: {
        transferNumber: 'TRF-WF-1', status: 'Approved',
        sourceWarehouseId: 'WH-MUM', sourceWarehouseName: 'Central Warehouse (Mumbai)',
        destWarehouseId: 'WH-DEL', destWarehouseName: 'Regional Hub (Delhi)',
        items: [{ itemCode: 'PRD-WOD', itemName: 'Wood Screw M4x35', qty: 200 }],
        createdBy: 'Pawan Kumar', createdAt: new Date().toISOString()
      }
    }
  });

  await api('/api/stock/transfer-status', {
    method: 'POST',
    body: { id: 'TRF-WF-1', nextStatus: 'Dispatched', productBarcodes: { 'PRD-WOD': 'BAR-WOD' } }
  });

  const mumInTransit = await stockOf('WH-MUM', 'PRD-WOD');
  check(
    'dispatched stock leaves availability but stays owned',
    mumInTransit.availableQty === mumBefore.availableQty - 200 &&
      mumInTransit.inTransitQty === 200 &&
      mumInTransit.totalQty === mumBefore.totalQty,
    JSON.stringify({ availableQty: mumInTransit.availableQty, inTransitQty: mumInTransit.inTransitQty, totalQty: mumInTransit.totalQty })
  );

  const delBefore = await stockOf('WH-DEL', 'PRD-WOD');
  await api('/api/stock/transfer-status', {
    method: 'POST',
    body: {
      id: 'TRF-WF-1', nextStatus: 'Received',
      productBarcodes: { 'PRD-WOD': 'BAR-WOD' },
      receiptDetails: {
        items: [{ itemCode: 'PRD-WOD', itemName: 'Wood Screw M4x35', qty: 200, receivedQty: 195, shortQty: 5, shortReason: 'Short on arrival' }],
        receivingRemarks: 'Five pieces missing.'
      }
    }
  });

  const mumAfter = await stockOf('WH-MUM', 'PRD-WOD');
  const delAfter = await stockOf('WH-DEL', 'PRD-WOD');
  check('in-transit is released at the source', mumAfter.inTransitQty === 0);
  check('the destination is credited with what arrived', delAfter.availableQty === delBefore.availableQty + 195,
    `${delBefore.availableQty} -> ${delAfter.availableQty}`);
  check('the shortfall is recorded in the ledger',
    (await api('/api/collections/movements')).body.docs.some(
      m => m.transactionType === 'Transfer Shortage' && Math.abs(m.qty) === 5
    ));

  /* ----------------------------------------------- every view must render */

  // This section is what caught System Settings failing on the local backend:
  // it imported the Firestore-only read helper, which threw. A view that
  // renders but logs an error is still broken.
  console.log('\nOpening every view as the administrator');
  const views = [
    'Overview Dashboard',
    'Warehouses Master',
    'Products Catalog',
    'Customer Master',
    'Live Stock Ledger',
    'Stock Transfers',
    'Overrides & Adjustments',
    'Stock In/Out Summary',
    'Immutable Audit Trail',
    'Strategic Analytics',
    'System Settings'
  ];

  for (const view of views) {
    consoleErrors = [];
    try {
      await openView(page, view);
    } catch (err) {
      check(`${view} opens`, false, err.message.split('\n')[0]);
      continue;
    }
    const text = await page.locator('body').innerText();
    const errors = realErrors();
    check(
      `${view} renders without errors`,
      text.length > 300 && errors.length === 0,
      errors.length ? errors[0].slice(0, 180) : `only ${text.length} characters rendered`
    );
  }

  /* ------------------------------------------- the live view reflects it all */

  console.log('\nChecking the terminal shows the result');
  await page.waitForTimeout(2000);
  await openView(page, 'Live Stock Ledger');
  const ledgerScreen = await page.locator('body').innerText();
  check('the stock view renders the updated position', ledgerScreen.length > 400);
  check('no console errors across the workflow', realErrors().length === 0, realErrors().slice(0, 2).join(' | '));

  /* -------------------------------------------------------- books must agree */

  console.log('\nReconciling');
  const reconcile = (await api('/api/stock/reconcile')).body;
  check('every balance agrees with the ledger',
    reconcile.discrepancies.length === 0,
    JSON.stringify(reconcile.discrepancies).slice(0, 300));
  check('nothing is stranded in transit',
    (reconcile.strandedInTransit || []).length === 0,
    JSON.stringify(reconcile.strandedInTransit));
  console.log(`        (${reconcile.checked} stock rows checked)`);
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
  console.log('All workflow checks passed.');
  process.exit(0);
} else {
  console.log(`${failures.length} check(s) failed:`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
