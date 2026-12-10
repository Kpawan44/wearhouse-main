import * as functions from "firebase-functions";
import * as admin from "firebase-admin";
import * as crypto from "crypto";

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MS = 900000;   // 15-minute lock once the threshold is hit
const ATTEMPT_WINDOW_MS = 900000;  // failures older than this no longer count

/**
 * Brute-force protection backed by Firestore.
 *
 * An in-process Map is not usable here: Cloud Functions scale horizontally and
 * recycle instances, so a per-instance counter resets on every cold start and
 * is bypassed entirely by concurrent instances.
 */
function rateLimitDocId(identifier: string): string {
  return Buffer.from(identifier).toString("base64url").slice(0, 400);
}

async function checkRateLimit(identifier: string): Promise<boolean> {
  const now = Date.now();
  try {
    const snap = await db.collection("authRateLimits").doc(rateLimitDocId(identifier)).get();
    if (!snap.exists) return true;
    const data = snap.data() || {};
    if ((data.lockUntil || 0) > now) return false;
    // Drop a stale streak so an old failure cannot lock out a later session.
    if (now - (data.lastAttemptAt || 0) > ATTEMPT_WINDOW_MS) return true;
    return (data.count || 0) < MAX_FAILED_ATTEMPTS;
  } catch (err) {
    // Fail closed: if the limiter cannot be consulted, do not offer an
    // unlimited guessing oracle.
    console.error("Rate limit lookup failed:", err);
    return false;
  }
}

async function recordFailedAttempt(identifier: string): Promise<void> {
  const now = Date.now();
  const ref = db.collection("authRateLimits").doc(rateLimitDocId(identifier));
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? (snap.data() || {}) : {};
      const withinWindow = now - (data.lastAttemptAt || 0) <= ATTEMPT_WINDOW_MS;
      const count = (withinWindow ? (data.count || 0) : 0) + 1;
      tx.set(ref, {
        count,
        lastAttemptAt: now,
        lockUntil: count >= MAX_FAILED_ATTEMPTS ? now + LOCK_DURATION_MS : 0
      }, { merge: true });
    });
  } catch (err) {
    console.error("Failed to record auth attempt:", err);
  }
}

async function clearRateLimit(identifier: string): Promise<void> {
  try {
    await db.collection("authRateLimits").doc(rateLimitDocId(identifier)).delete();
  } catch (err) {
    console.error("Failed to clear rate limit:", err);
  }
}

export const authBridge = functions.https.onRequest(async (req, res) => {
  // Set CORS headers
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }

  if (req.method !== "POST") {
    res.status(405).json({ error: "Method Not Allowed" });
    return;
  }

  const clientIp = (req.headers["x-forwarded-for"] as string) || req.socket.remoteAddress || "unknown";
  const { email, pin } = req.body || {};

  if (!email || typeof email !== "string" || !pin || typeof pin !== "string") {
    res.status(400).json({ error: "Invalid authentication parameters." });
    return;
  }

  if (email.length > 320 || pin.length > 256) {
    res.status(400).json({ error: "Invalid authentication parameters." });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();
  const rateLimitKey = `${clientIp}_${normalizedEmail}`;

  if (!(await checkRateLimit(rateLimitKey))) {
    res.status(429).json({ error: "Too many failed attempts. Please try again in 15 minutes." });
    return;
  }

  try {
    // 1. Locate user in /users collection. There is deliberately no special
    // case for any particular address: every account is looked up the same way
    // and must carry its own credential.
    let targetUid = "";
    let userData: any = null;

    const snap = await db.collection("users").where("email", "==", normalizedEmail).limit(1).get();
    if (!snap.empty) {
      targetUid = snap.docs[0].id;
      userData = snap.docs[0].data();
    }

    if (!userData || userData.status === "Disabled") {
      await recordFailedAttempt(rateLimitKey);
      res.status(401).json({ error: "Authentication failed. Invalid credentials or inactive profile." });
      return;
    }

    // 2. Constant-time secure verification. An account with no stored PIN can
    // never authenticate; it must not fall back to a built-in default.
    const storedPin = userData.pin || null;
    if (!storedPin) {
      await recordFailedAttempt(rateLimitKey);
      res.status(401).json({ error: "Authentication failed. Invalid credentials." });
      return;
    }

    const inputHash = crypto.createHash("sha256").update(pin.trim()).digest();
    const storedHash = crypto.createHash("sha256").update(storedPin.trim()).digest();

    if (!crypto.timingSafeEqual(inputHash, storedHash)) {
      await recordFailedAttempt(rateLimitKey);
      res.status(401).json({ error: "Authentication failed. Invalid credentials." });
      return;
    }

    // 3. Clear rate limit on success
    await clearRateLimit(rateLimitKey);

    // 4. Mint Firebase Custom Token for exact target UID
    const customToken = await admin.auth().createCustomToken(targetUid, {
      role: userData.role || "Store Operator",
      warehouseId: userData.warehouseId || "WH-001"
    });

    res.status(200).json({
      success: true,
      token: customToken,
      uid: targetUid,
      role: userData.role,
      name: userData.name || "Authorized Operator",
      warehouseId: userData.warehouseId || "WH-001"
    });
  } catch (error: any) {
    console.error("AuthBridge Exception:", error?.message || error);
    res.status(500).json({ error: "Internal authentication service error." });
  }
});
