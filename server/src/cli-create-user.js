#!/usr/bin/env node
/**
 * Creates an operator account from the command line.
 *
 * Used for the first Super Admin on a fresh install, and whenever an operator
 * needs to be added without a working sign-in. The PIN is read from stdin or
 * the STOCKFLOW_PIN variable so it never lands in the shell history.
 */

import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { initDb } from './db.js';
import { createUser, ROLES, countUsers, validatePinStrength } from './auth.js';

initDb();

const rl = readline.createInterface({ input: stdin, output: stdout });

const name = process.env.STOCKFLOW_NAME || (await rl.question('Full name: '));
const username = process.env.STOCKFLOW_USERNAME || (await rl.question('Username (for sign-in): '));
const email = process.env.STOCKFLOW_EMAIL || (await rl.question('Email (optional): '));

let role = process.env.STOCKFLOW_ROLE;
if (!role) {
  console.log(`Roles: ${ROLES.join(' | ')}`);
  role = (await rl.question('Role [Super Admin]: ')) || 'Super Admin';
}

const warehouseId = process.env.STOCKFLOW_WAREHOUSE || (await rl.question('Warehouse code (e.g. WH-MUM): '));

let pin = process.env.STOCKFLOW_PIN;
if (!pin) {
  pin = await rl.question('PIN (at least 6 characters): ');
  const confirm = await rl.question('Confirm PIN: ');
  if (pin !== confirm) {
    console.error('\nPINs do not match. Nothing was created.');
    rl.close();
    process.exit(1);
  }
}

const problem = validatePinStrength(pin);
if (problem) {
  console.error(`\n${problem} Nothing was created.`);
  rl.close();
  process.exit(1);
}

try {
  const uid = createUser({ name, username, email, role, warehouseId, pin });
  console.log(`\nCreated ${role} "${name}" (${uid}).`);
  console.log(`There ${countUsers() === 1 ? 'is' : 'are'} now ${countUsers()} operator account(s).`);
} catch (err) {
  console.error(`\nCould not create the account: ${err.message}`);
  rl.close();
  process.exit(1);
}

rl.close();
