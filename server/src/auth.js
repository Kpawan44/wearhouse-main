/**
 * Authentication and authorisation.
 *
 * PINs are hashed with scrypt and a per-user random salt, so the database no
 * longer holds anything that can be replayed as a credential. Sessions are
 * opaque random tokens stored as SHA-256 hashes: a leaked database gives an
 * attacker neither the PINs nor a usable live session.
 */

import crypto from 'node:crypto';
import { getDb } from './db.js';

const SCRYPT_KEYLEN = 64;
const SCRYPT_COST = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // one warehouse shift plus slack
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

export const ROLES = ['Super Admin', 'Store Operator', 'Viewer'];
export const STOCK_WRITE_ROLES = new Set(['Super Admin', 'Store Operator']);

/* --------------------------------------------------------------- PIN hashing */

export function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pin, salt, SCRYPT_KEYLEN, SCRYPT_COST).toString('hex');
  return { hash, salt };
}

export function verifyPin(pin, hash, salt) {
  if (!hash || !salt) return false;
  let candidate;
  try {
    candidate = crypto.scryptSync(pin, salt, SCRYPT_KEYLEN, SCRYPT_COST);
  } catch {
    return false;
  }
  const expected = Buffer.from(hash, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

/* ------------------------------------------------------------ rate limiting */

export function isLockedOut(identifier) {
  const row = getDb()
    .prepare(`SELECT count, last_attempt, locked_until FROM auth_attempts WHERE identifier = ?`)
    .get(identifier);
  if (!row) return false;
  const now = Date.now();
  if (row.locked_until > now) return true;
  if (now - row.last_attempt > ATTEMPT_WINDOW_MS) return false;
  return row.count >= MAX_FAILED_ATTEMPTS;
}

export function recordFailedAttempt(identifier) {
  const now = Date.now();
  const db = getDb();
  const row = db
    .prepare(`SELECT count, last_attempt FROM auth_attempts WHERE identifier = ?`)
    .get(identifier);
  const withinWindow = row && now - row.last_attempt <= ATTEMPT_WINDOW_MS;
  const count = (withinWindow ? row.count : 0) + 1;
  db.prepare(
    `INSERT INTO auth_attempts (identifier, count, last_attempt, locked_until)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(identifier) DO UPDATE
       SET count = excluded.count,
           last_attempt = excluded.last_attempt,
           locked_until = excluded.locked_until`
  ).run(identifier, count, now, count >= MAX_FAILED_ATTEMPTS ? now + LOCK_DURATION_MS : 0);
}

export function clearFailedAttempts(identifier) {
  getDb().prepare(`DELETE FROM auth_attempts WHERE identifier = ?`).run(identifier);
}

/* ----------------------------------------------------------------- sessions */

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function issueSession(uid, device) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO sessions (token_hash, uid, issued_at, expires_at, device)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(hashToken(token), uid, now, now + SESSION_TTL_MS, device || null);
  return { token, expiresAt: now + SESSION_TTL_MS };
}

export function revokeSession(token) {
  getDb().prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(hashToken(token));
}

export function revokeAllSessionsFor(uid) {
  getDb().prepare(`DELETE FROM sessions WHERE uid = ?`).run(uid);
}

/**
 * Resolves a bearer token to a live user. Returns null for an unknown or
 * expired token, and for a user who has since been disabled — so disabling an
 * operator takes effect on their next request rather than at next sign-in.
 */
export function resolveSession(token) {
  if (!token) return null;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT s.expires_at, u.uid, u.name, u.role, u.warehouse_id, u.status
         FROM sessions s JOIN users u ON u.uid = s.uid
        WHERE s.token_hash = ?`
    )
    .get(hashToken(token));
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(hashToken(token));
    return null;
  }
  if (row.status === 'Disabled') return null;
  return {
    uid: row.uid,
    name: row.name,
    role: row.role,
    warehouseId: row.warehouse_id || ''
  };
}

export function purgeExpiredSessions() {
  return getDb().prepare(`DELETE FROM sessions WHERE expires_at < ?`).run(Date.now()).changes;
}

/* ------------------------------------------------------------------- sign in */

export function authenticate(identifier, pin, device) {
  const id = String(identifier || '').trim().toLowerCase();
  if (!id || !pin) return { ok: false, error: 'Username and PIN are required.' };

  if (isLockedOut(id)) {
    return {
      ok: false,
      error: 'Too many failed attempts. Please try again in 15 minutes.',
      status: 429
    };
  }

  const user = getDb()
    .prepare(
      `SELECT * FROM users
        WHERE lower(email) = ? OR lower(username) = ? OR lower(name) = ?
        LIMIT 1`
    )
    .get(id, id, id);

  // Same response whether the account is missing, disabled or the PIN is wrong,
  // so the endpoint cannot be used to enumerate valid operators.
  const failure = { ok: false, error: 'Invalid username or PIN.', status: 401 };

  if (!user || user.status === 'Disabled') {
    recordFailedAttempt(id);
    return failure;
  }
  if (!verifyPin(String(pin), user.pin_hash, user.pin_salt)) {
    recordFailedAttempt(id);
    return failure;
  }

  clearFailedAttempts(id);
  const session = issueSession(user.uid, device);
  return {
    ok: true,
    token: session.token,
    expiresAt: session.expiresAt,
    user: {
      uid: user.uid,
      name: user.name,
      email: user.email || '',
      username: user.username || '',
      role: user.role,
      warehouseId: user.warehouse_id || '',
      mustChangePin: !!user.must_change_pin
    }
  };
}

export function changePin(uid, currentPin, newPin) {
  const db = getDb();
  const user = db.prepare(`SELECT * FROM users WHERE uid = ?`).get(uid);
  if (!user) return { ok: false, error: 'User not found.' };

  // A user forced to set a PIN on first sign-in has nothing to prove yet.
  if (!user.must_change_pin && !verifyPin(String(currentPin || ''), user.pin_hash, user.pin_salt)) {
    return { ok: false, error: 'Current PIN is incorrect.', status: 401 };
  }
  const problem = validatePinStrength(newPin);
  if (problem) return { ok: false, error: problem, status: 400 };

  const { hash, salt } = hashPin(String(newPin));
  db.prepare(
    `UPDATE users SET pin_hash = ?, pin_salt = ?, must_change_pin = 0, updated_at = ?
      WHERE uid = ?`
  ).run(hash, salt, new Date().toISOString(), uid);

  // Every other session for this user is invalidated, so a stolen session does
  // not survive the PIN change that was meant to shut it out.
  db.prepare(`DELETE FROM sessions WHERE uid = ?`).run(uid);
  return { ok: true };
}

export function validatePinStrength(pin) {
  const value = String(pin || '');
  if (value.length < 6) return 'PIN must be at least 6 characters.';
  if (/^(.)\1+$/.test(value)) return 'PIN cannot be a single repeated character.';
  const trivial = new Set([
    '123456', '654321', '000000', '111111', '123123', '121212',
    '112233', '123456789', 'password', 'abcdef', '098765'
  ]);
  if (trivial.has(value.toLowerCase())) return 'That PIN is too common. Please choose another.';
  if (/^(?:0123456789|1234567890|9876543210)/.test(value)) {
    return 'PIN cannot be a run of consecutive digits.';
  }
  return null;
}

/* ------------------------------------------------------------- express middleware */

export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const session = resolveSession(token);
  if (!session) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  req.user = session;
  req.token = token;
  next();
}

export function requireRole(...roles) {
  const allowed = new Set(roles);
  return (req, res, next) => {
    if (!req.user || !allowed.has(req.user.role)) {
      return res.status(403).json({
        error: `Access denied: role "${req.user?.role || 'none'}" is not authorized for this action.`
      });
    }
    next();
  };
}

export const requireStockWrite = requireRole('Super Admin', 'Store Operator');
export const requireSuperAdmin = requireRole('Super Admin');

/* ------------------------------------------------------------ user management */

export function createUser({ name, email, username, role, warehouseId, pin, mustChangePin = false }) {
  if (!ROLES.includes(role)) throw new Error(`Invalid role: ${role}`);
  if (!name || !String(name).trim()) throw new Error('Name is required.');
  if (!pin) throw new Error('An initial PIN is required.');
  const problem = validatePinStrength(pin);
  if (problem) throw new Error(problem);

  const uid = `usr_${crypto.randomBytes(9).toString('hex')}`;
  const { hash, salt } = hashPin(String(pin));
  const now = new Date().toISOString();

  getDb()
    .prepare(
      `INSERT INTO users
         (uid, name, email, username, role, warehouse_id, status,
          pin_hash, pin_salt, must_change_pin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Active', ?, ?, ?, ?, ?)`
    )
    .run(
      uid,
      String(name).trim(),
      email ? String(email).trim().toLowerCase() : null,
      username ? String(username).trim() : null,
      role,
      warehouseId || null,
      hash,
      salt,
      mustChangePin ? 1 : 0,
      now,
      now
    );

  return uid;
}

export function countUsers() {
  return getDb().prepare(`SELECT COUNT(*) AS n FROM users`).get().n;
}
