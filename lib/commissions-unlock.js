'use strict';

const crypto = require('crypto');

// How long an entered 4-digit code keeps Commissions / Reports / API unlocked.
// Matches the express-session cookie lifetime (24h) the unlock used to live in.
const UNLOCK_TTL_MS = 24 * 60 * 60 * 1000;

// The unlock used to live ONLY in the express-session cookie. The app runs in
// an iframe inside the Shopify admin, so that cookie is a third-party cookie,
// and Safari / Chrome Incognito / strict-privacy profiles drop it. Symptom:
// the code verifies (200) but the very next request is told to enter the code
// again (403 PIN_REQUIRED), over and over.
//
// So the unlock is also recorded server-side, keyed by the staff member and the
// `sid` claim of the Shopify session token that every request already carries
// (validated by validateAuthenticatedSession). `sid` identifies that person's
// Shopify admin login session, so the unlock behaves like the cookie did
// ("this browser session") without needing a cookie to round-trip. Only a
// SHA-256 of `sid` is stored, never the raw value.
function unlockKeyFromPayload(payload) {
  const sid = payload && typeof payload.sid === 'string' ? payload.sid.trim() : '';
  if (!sid) return null;
  return crypto.createHash('sha256').update(sid).digest('hex');
}

function createCommissionsUnlock({ staffStore, decodeSessionToken, ttlMs = UNLOCK_TTL_MS, log = console }) {
  // Decoded once per request; the token was already validated upstream.
  async function unlockKeyFor(req) {
    if (req._commissionsUnlockKey !== undefined) return req._commissionsUnlockKey;
    let key = null;
    const match = req.headers?.authorization?.match(/Bearer (.+)/);
    if (match) {
      try {
        key = unlockKeyFromPayload(await decodeSessionToken(match[1]));
      } catch (err) {
        log.warn('[commissions-unlock] could not read session token:', err.message);
      }
    }
    req._commissionsUnlockKey = key;
    return key;
  }

  return {
    // True when this person has already entered their code: via the session
    // cookie when the browser keeps it, otherwise via their Shopify session.
    async isUnlocked(req, staff) {
      if (!staff?.id) return false;
      if (req.session?.commissionsUnlockedFor === staff.id) return true;
      const key = await unlockKeyFor(req);
      if (!key) return false;
      try {
        const unlocked = await staffStore.hasPinUnlock(staff.id, key);
        if (unlocked) {
          // Visible in Vercel logs: how often the cookie is NOT surviving.
          log.log('[commissions-unlock] unlocked via Shopify session (cookie not sent)');
        }
        return unlocked;
      } catch (err) {
        // A database blip should re-show the code prompt, not a 500.
        log.error('[commissions-unlock] lookup failed', err);
        return false;
      }
    },

    // Call after a code is set / verified / changed.
    async markUnlocked(req, staff) {
      req.session.commissionsUnlockedFor = staff.id;
      const key = await unlockKeyFor(req);
      if (!key) return;
      try {
        await staffStore.recordPinUnlock(staff.id, key, Date.now() + ttlMs);
      } catch (err) {
        // The cookie may still carry the unlock; don't fail a correct code.
        log.error('[commissions-unlock] could not record unlock', err);
      }
    },

    // A manager reset or replaced this person's code: drop every unlock.
    async revoke(staffId) {
      try {
        await staffStore.clearPinUnlocks(staffId);
      } catch (err) {
        log.error('[commissions-unlock] could not clear unlocks', err);
      }
    },
  };
}

module.exports = { createCommissionsUnlock, unlockKeyFromPayload, UNLOCK_TTL_MS };
