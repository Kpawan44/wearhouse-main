#!/usr/bin/env node
/**
 * Creates an operator account from the command line.
 *
 * Used for the first Super Admin on a fresh install, and whenever an operator
 * needs adding without a working sign-in.
 *
 * Interactive:
 *   npm run init-admin
 *
 * Scripted (every value supplied, nothing prompted):
 *   STOCKFLOW_NAME="Pawan Kumar" STOCKFLOW_USERNAME=pawan STOCKFLOW_ROLE="Super Admin" \
 *   STOCKFLOW_WAREHOUSE=WH-MUM STOCKFLOW_PIN='choose-a-good-one' node src/cli-create-user.js
 *
 * Prompts are read through readline's async iterator rather than
 * rl.question(). With piped input, question() resolved once and then never
 * again, so the process died on the second prompt with an unsettled await.
 */

import readline from 'node:readline';
import { stdin, stdout, exit } from 'node:process';
import { initDb } from './db.js';
import { createUser, ROLES, countUsers, validatePinStrength } from './auth.js';

const interactive = Boolean(stdin.isTTY);
const rl = readline.createInterface({ input: stdin, output: stdout, terminal: interactive });
const lines = rl[Symbol.asyncIterator]();

let hideInput = false;
if (interactive) {
  // Keeps a PIN off the screen as it is typed. Private readline API, so it is
  // wrapped: if it ever stops working the PIN echoes, which is untidy but not
  // a failure.
  const original = rl._writeToOutput?.bind(rl);
  if (original) {
    rl._writeToOutput = chunk => {
      if (!hideInput) return original(chunk);
      // Keep the prompt itself visible; mask only what is typed after it.
      if (chunk.includes(':')) return original(chunk);
      stdout.write('*'.repeat(Math.max(0, chunk.replace(/[\r\n]/g, '').length)));
    };
  }
}

async function ask(prompt, { hidden = false } = {}) {
  stdout.write(prompt);
  hideInput = hidden;
  const { value, done } = await lines.next();
  hideInput = false;
  if (hidden) stdout.write('\n');
  if (done) {
    stdout.write('\nNo more input. Nothing was created.\n');
    rl.close();
    exit(1);
  }
  return String(value ?? '').trim();
}

function fail(message) {
  stdout.write(`\n${message}\n`);
  rl.close();
  exit(1);
}

initDb();

const firstAccount = countUsers() === 0;
if (firstAccount) {
  stdout.write('\nNo operator accounts exist yet. This one will be the Super Admin.\n\n');
}

const name = process.env.STOCKFLOW_NAME || (await ask('Full name: '));
if (!name) fail('A name is required. Nothing was created.');

const username =
  process.env.STOCKFLOW_USERNAME || (await ask('Username (used to sign in): '));
if (!username) fail('A username is required. Nothing was created.');

const email = process.env.STOCKFLOW_EMAIL ?? (await ask('Email (optional, press Enter to skip): '));

let role = process.env.STOCKFLOW_ROLE;
if (!role) {
  if (firstAccount) {
    role = 'Super Admin';
    stdout.write('Role: Super Admin (the first account)\n');
  } else {
    stdout.write(`\nRoles: ${ROLES.join(' | ')}\n`);
    role = (await ask('Role [Store Operator]: ')) || 'Store Operator';
  }
}
if (!ROLES.includes(role)) {
  fail(`"${role}" is not a valid role. Choose one of: ${ROLES.join(', ')}. Nothing was created.`);
}

const warehouseId =
  process.env.STOCKFLOW_WAREHOUSE || (await ask('Warehouse code (e.g. WH-MUM): '));

let pin = process.env.STOCKFLOW_PIN;
if (!pin) {
  pin = await ask('PIN (at least 6 characters): ', { hidden: true });
  const problem = validatePinStrength(pin);
  if (problem) fail(`${problem} Nothing was created.`);

  const confirm = await ask('Confirm PIN: ', { hidden: true });
  if (pin !== confirm) fail('The PINs do not match. Nothing was created.');
} else {
  const problem = validatePinStrength(pin);
  if (problem) fail(`${problem} Nothing was created.`);
}

try {
  const uid = createUser({ name, username, email, role, warehouseId, pin });
  const total = countUsers();
  stdout.write(`\nCreated ${role} "${name}".\n`);
  stdout.write(`  Username: ${username}\n`);
  stdout.write(`  Warehouse: ${warehouseId || '(none assigned)'}\n`);
  stdout.write(`  Account id: ${uid}\n`);
  stdout.write(`\nThere ${total === 1 ? 'is' : 'are'} now ${total} operator account(s).\n`);
  if (firstAccount) {
    stdout.write('\nStart the server and sign in with that username and PIN:\n');
    stdout.write('  npm run server\n');
  }
  stdout.write('\n');
} catch (err) {
  fail(`Could not create the account: ${err.message}`);
}

rl.close();
exit(0);
