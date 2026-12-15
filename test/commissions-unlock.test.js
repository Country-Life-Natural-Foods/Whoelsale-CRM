'use strict';

// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryStaffStore } = require('../lib/staff-store');
const { createCommissionsUnlock, unlockKeyFromPayload } = require('../lib/commissions-unlock');

const quietLog = { log() {}, warn() {}, error() {} };

// Stand-in for shopify.session.decodeSessionToken: "tok-<sid>" is a valid
// Shopify session token for that sid; anything else is rejected.
async function fakeDecode(token) {
  if (!token.startsWith('tok-')) throw new Error('bad token');
  return { sub: 'user-1', sid: token.slice(4) };
}

function makeUnlock(overrides = {}) {
  const staffStore = createMemoryStaffStore();
  const unlock = createCommissionsUnlock({ staffStore, decodeSessionToken: fakeDecode, log: quietLog, ...overrides });
  return { staffStore, unlock };
}

// One incoming request. `cookieUnlockedFor` simulates the browser sending back
// the express-session cookie that holds the unlock (omit it = cookie dropped).
function request({ token, cookieUnlockedFor } = {}) {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    session: cookieUnlockedFor ? { commissionsUnlockedFor: cookieUnlockedFor } : {},
  };
}

const rep = { id: 'staff_rep' };
const other = { id: 'staff_other' };

test('unlockKeyFromPayload hashes the session id and ignores tokens without one', () => {
  const key = unlockKeyFromPayload({ sid: 'abc' });
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notEqual(key, 'abc');
  assert.equal(key, unlockKeyFromPayload({ sid: 'abc' }));
  assert.notEqual(key, unlockKeyFromPayload({ sid: 'abd' }));
  assert.equal(unlockKeyFromPayload({}), null);
  assert.equal(unlockKeyFromPayload({ sid: '  ' }), null);
  assert.equal(unlockKeyFromPayload(null), null);
});

test('the reported bug: code verifies, then the next request arrives WITHOUT the cookie and is still unlocked', async () => {
  const { unlock } = makeUnlock();

  const verify = request({ token: 'tok-admin-session-1' });
  await unlock.markUnlocked(verify, rep);
  assert.equal(verify.session.commissionsUnlockedFor, rep.id, 'cookie session is still set for browsers that keep it');

  // The browser dropped the third-party cookie: empty session, same Shopify admin session.
  const next = request({ token: 'tok-admin-session-1' });
  assert.equal(await unlock.isUnlocked(next, rep), true);
});

test('still unlocked through the cookie alone (no token needed)', async () => {
  const { unlock } = makeUnlock();
  assert.equal(await unlock.isUnlocked(request({ cookieUnlockedFor: rep.id }), rep), true);
});

test('locked when nothing proves the code was entered', async () => {
  const { unlock } = makeUnlock();
  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s1' }), rep), false, 'never entered');
  assert.equal(await unlock.isUnlocked(request(), rep), false, 'no token, no cookie');
  assert.equal(await unlock.isUnlocked(request({ token: 'not-a-real-token' }), rep), false, 'undecodable token');
  assert.equal(await unlock.isUnlocked(request({ cookieUnlockedFor: other.id }), rep), false, 'cookie is for someone else');
  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s1' }), null), false, 'no staff record');
});

test('an unlock belongs to one person on one Shopify session', async () => {
  const { unlock } = makeUnlock();
  await unlock.markUnlocked(request({ token: 'tok-s1' }), rep);

  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s1' }), rep), true);
  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s2' }), rep), false, 'same person, different login session');
  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s1' }), other), false, 'different person, same login session');
});

test('the unlock expires', async () => {
  const { unlock } = makeUnlock({ ttlMs: 20 });
  await unlock.markUnlocked(request({ token: 'tok-s1' }), rep);
  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s1' }), rep), true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s1' }), rep), false);
});

test('a manager reset / new code revokes every unlock for that person only', async () => {
  const { unlock } = makeUnlock();
  await unlock.markUnlocked(request({ token: 'tok-s1' }), rep);
  await unlock.markUnlocked(request({ token: 'tok-s2' }), rep);
  await unlock.markUnlocked(request({ token: 'tok-s1' }), other);

  await unlock.revoke(rep.id);

  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s1' }), rep), false);
  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s2' }), rep), false);
  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s1' }), other), true);
});

test('a storage failure re-shows the code prompt instead of crashing, and never fails a correct code', async () => {
  const { staffStore, unlock } = makeUnlock();
  staffStore.hasPinUnlock = async () => { throw new Error('db down'); };
  staffStore.recordPinUnlock = async () => { throw new Error('db down'); };
  staffStore.clearPinUnlocks = async () => { throw new Error('db down'); };

  assert.equal(await unlock.isUnlocked(request({ token: 'tok-s1' }), rep), false);

  const verify = request({ token: 'tok-s1' });
  await assert.doesNotReject(unlock.markUnlocked(verify, rep));
  assert.equal(verify.session.commissionsUnlockedFor, rep.id, 'cookie path still set');
  await assert.doesNotReject(unlock.revoke(rep.id));
});
