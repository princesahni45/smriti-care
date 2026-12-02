// test/rules_emulator/cloud_function.spec.js
//
// Security & atomicity integration tests for `verifyAndLinkPatientCode`
// running against the Firebase Firestore Local Emulator.

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'smriti-care-security-test';

const assert = require('assert');
const admin = require('../../functions/node_modules/firebase-admin');
const { verifyAndLinkPatientCode } = require('../../functions/lib/index.js');

const PROJECT_ID = process.env.GCLOUD_PROJECT;

async function clearEmulatorFirestore() {
  const res = await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' }
  );
  if (!res.ok) {
    throw new Error(`Failed to clear Firestore emulator: ${res.status} ${res.statusText}`);
  }
}

describe('Smriti Care — Cloud Function Security Tests (verifyAndLinkPatientCode)', () => {
  const db = admin.firestore();

  beforeEach(async () => {
    await clearEmulatorFirestore();
  });

  it('1. Rejects unauthenticated callers (missing auth, null auth, empty uid)', async () => {
    await assert.rejects(
      () => verifyAndLinkPatientCode.run({ auth: undefined, data: { code: 'SMR-4827-KP' } }),
      (err) => err.code === 'unauthenticated'
    );

    await assert.rejects(
      () => verifyAndLinkPatientCode.run({ auth: null, data: { code: 'SMR-4827-KP' } }),
      (err) => err.code === 'unauthenticated'
    );

    await assert.rejects(
      () => verifyAndLinkPatientCode.run({ auth: { uid: '' }, data: { code: 'SMR-4827-KP' } }),
      (err) => err.code === 'unauthenticated'
    );
  });

  it('2. Rejects authenticated callers with invalid, malformed, nonexistent, or inactive codes', async () => {
    const auth = { uid: 'anon_caller_1', token: {} };

    // Missing / non-string / short code
    await assert.rejects(
      () => verifyAndLinkPatientCode.run({ auth, data: {} }),
      (err) => err.code === 'invalid-argument'
    );
    await assert.rejects(
      () => verifyAndLinkPatientCode.run({ auth, data: { code: 'SMR' } }),
      (err) => err.code === 'invalid-argument'
    );

    // Slash-containing / path-traversal / malformed codes
    const malformedCodes = [
      'SMR-1234/SUB/DOC',
      '../../USERS/ADMIN',
      'SMR-12/3-AB',
      'SMR-1234\\AB',
      'SMR-123-AB',
      'SMR-12345-AB',
      'XYZ-1234-AB',
      'SMR-1234-AB!',
      'SMR_1234_AB',
    ];
    for (const badCode of malformedCodes) {
      await assert.rejects(
        () => verifyAndLinkPatientCode.run({ auth, data: { code: badCode } }),
        (err) => err.code === 'invalid-argument',
        `Expected invalid-argument for malformed code: ${badCode}`
      );
    }

    // Nonexistent code
    await assert.rejects(
      () => verifyAndLinkPatientCode.run({ auth, data: { code: 'SMR-9999-ZZ' } }),
      (err) => err.code === 'not-found'
    );

    // Inactive code
    await db.collection('patientAccessCodes').doc('SMR-INAC-01').set({
      code: 'SMR-INAC-01',
      patientId: 'MC-2048',
      caregiverId: 'cg_mohak_01',
      isActive: false,
      isLinked: false,
    });

    await assert.rejects(
      () => verifyAndLinkPatientCode.run({ auth, data: { code: 'SMR-INAC-01' } }),
      (err) => err.code === 'failed-precondition'
    );
  });

  it('3. Rejects expired codes (Firestore Timestamp and legacy ISO string)', async () => {
    const auth = { uid: 'anon_caller_exp', token: {} };

    await db.collection('patientAccessCodes').doc('SMR-EXPD-01').set({
      code: 'SMR-EXPD-01',
      patientId: 'MC-2048',
      caregiverId: 'cg_mohak_01',
      isActive: true,
      isLinked: false,
      expiresAtTimestamp: admin.firestore.Timestamp.fromDate(new Date(Date.now() - 60_000)),
    });

    await assert.rejects(
      () => verifyAndLinkPatientCode.run({ auth, data: { code: 'SMR-EXPD-01' } }),
      (err) => err.code === 'failed-precondition'
    );

    await db.collection('patientAccessCodes').doc('SMR-EXPD-02').set({
      code: 'SMR-EXPD-02',
      patientId: 'MC-2048',
      caregiverId: 'cg_mohak_01',
      isActive: true,
      isLinked: false,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    await assert.rejects(
      () => verifyAndLinkPatientCode.run({ auth, data: { code: 'SMR-EXPD-02' } }),
      (err) => err.code === 'failed-precondition'
    );
  });

  it('4. Rejects already-linked and reused codes', async () => {
    await db.collection('patientAccessCodes').doc('SMR-USED-01').set({
      code: 'SMR-USED-01',
      patientId: 'MC-2048',
      caregiverId: 'cg_mohak_01',
      isActive: true,
      isLinked: true,
      linkedUid: 'prior_device_uid',
      expiresAtTimestamp: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 86_400_000)),
    });

    await assert.rejects(
      () => verifyAndLinkPatientCode.run({
        auth: { uid: 'second_device_uid', token: {} },
        data: { code: 'SMR-USED-01' },
      }),
      (err) => err.code === 'already-exists'
    );

    // Sequential reuse after a valid redemption
    await db.collection('patientAccessCodes').doc('SMR-ONCE-01').set({
      code: 'SMR-ONCE-01',
      patientId: 'MC-2048',
      patientName: 'Mr. Ramesh Das',
      caregiverId: 'cg_mohak_01',
      isActive: true,
      isLinked: false,
      expiresAtTimestamp: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 86_400_000)),
    });

    const firstRes = await verifyAndLinkPatientCode.run({
      auth: { uid: 'device_one', token: {} },
      data: { code: 'SMR-ONCE-01' },
    });
    assert.strictEqual(firstRes.success, true);

    await assert.rejects(
      () => verifyAndLinkPatientCode.run({
        auth: { uid: 'device_two', token: {} },
        data: { code: 'SMR-ONCE-01' },
      }),
      (err) => err.code === 'already-exists'
    );
  });

  it('5. Links valid code to the correct patient and authenticated caller session', async () => {
    await db.collection('patientAccessCodes').doc('SMR-7777-AA').set({
      code: 'SMR-7777-AA',
      patientId: 'MC-2048',
      patientName: 'Mr. Ramesh Das',
      caregiverId: 'cg_mohak_01',
      isActive: true,
      isLinked: false,
      expiresAtTimestamp: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 86_400_000)),
    });

    const res = await verifyAndLinkPatientCode.run({
      auth: { uid: 'verified_anon_uid', token: {} },
      data: { code: '  smr-7777-aa  ' },
    });

    assert.deepStrictEqual(res, {
      success: true,
      patientId: 'MC-2048',
      patientName: 'Mr. Ramesh Das',
    });

    const codeSnap = await db.collection('patientAccessCodes').doc('SMR-7777-AA').get();
    assert.strictEqual(codeSnap.data().isLinked, true);
    assert.strictEqual(codeSnap.data().linkedUid, 'verified_anon_uid');
    assert.ok(codeSnap.data().linkedAt);

    const sessionSnap = await db.collection('patientSessions').doc('verified_anon_uid').get();
    assert.strictEqual(sessionSnap.exists, true);
    assert.strictEqual(sessionSnap.data().patientId, 'MC-2048');
    assert.strictEqual(sessionSnap.data().code, 'SMR-7777-AA');
    assert.strictEqual(sessionSnap.data().anonymousUid, 'verified_anon_uid');
    assert.strictEqual(sessionSnap.data().isLinked, true);
  });

  it('6. Enforces atomicity under concurrent redemption attempts (only one caller wins)', async () => {
    await db.collection('patientAccessCodes').doc('SMR-RACE-01').set({
      code: 'SMR-RACE-01',
      patientId: 'MC-2048',
      patientName: 'Mr. Ramesh Das',
      caregiverId: 'cg_mohak_01',
      isActive: true,
      isLinked: false,
      expiresAtTimestamp: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 86_400_000)),
    });

    const uids = ['race_uid_1', 'race_uid_2', 'race_uid_3'];
    const results = await Promise.allSettled(
      uids.map((uid) =>
        verifyAndLinkPatientCode.run({
          auth: { uid, token: {} },
          data: { code: 'SMR-RACE-01' },
        })
      )
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.strictEqual(fulfilled.length, 1, 'Exactly one concurrent caller must succeed');
    assert.strictEqual(rejected.length, 2, 'All other concurrent callers must be rejected');
    for (const r of rejected) {
      assert.strictEqual(r.reason.code, 'already-exists');
    }

    const codeSnap = await db.collection('patientAccessCodes').doc('SMR-RACE-01').get();
    const winnerUid = codeSnap.data().linkedUid;
    assert.ok(uids.includes(winnerUid));

    for (const uid of uids) {
      const sessionSnap = await db.collection('patientSessions').doc(uid).get();
      if (uid === winnerUid) {
        assert.strictEqual(sessionSnap.exists, true);
        assert.strictEqual(sessionSnap.data().patientId, 'MC-2048');
      } else {
        assert.strictEqual(sessionSnap.exists, false);
      }
    }
  });

  it('7. Does not expose caregiver PII or internal fields in the response', async () => {
    await db.collection('patientAccessCodes').doc('SMR-PII1-01').set({
      code: 'SMR-PII1-01',
      patientId: 'MC-2048',
      patientName: 'Mr. Ramesh Das',
      caregiverId: 'cg_secret_uid',
      caregiverName: 'Mohak Singh',
      caregiverEmail: 'singhmohak360@gmail.com',
      caregiverPhone: '+91 98765 43210',
      isActive: true,
      isLinked: false,
      expiresAtTimestamp: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 86_400_000)),
    });

    const res = await verifyAndLinkPatientCode.run({
      auth: { uid: 'anon_pii_check', token: {} },
      data: { code: 'SMR-PII1-01' },
    });

    assert.deepStrictEqual(Object.keys(res).sort(), ['patientId', 'patientName', 'success']);
    assert.strictEqual(res.caregiverId, undefined);
    assert.strictEqual(res.caregiverName, undefined);
    assert.strictEqual(res.caregiverEmail, undefined);
    assert.strictEqual(res.caregiverPhone, undefined);
  });

  it('8. Ignores client-supplied UIDs, caregiverIds, and patientIds in request data', async () => {
    await db.collection('patientAccessCodes').doc('SMR-SPOF-01').set({
      code: 'SMR-SPOF-01',
      patientId: 'MC-2048',
      patientName: 'Mr. Ramesh Das',
      caregiverId: 'real_cg_uid',
      isActive: true,
      isLinked: false,
      expiresAtTimestamp: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 86_400_000)),
    });

    const res = await verifyAndLinkPatientCode.run({
      auth: { uid: 'real_caller_uid', token: {} },
      data: {
        code: 'SMR-SPOF-01',
        uid: 'spoofed_uid',
        anonymousUid: 'spoofed_anon_uid',
        callerUid: 'spoofed_caller_uid',
        caregiverId: 'spoofed_caregiver_uid',
        patientId: 'MC-9999-HIJACK',
      },
    });

    assert.strictEqual(res.patientId, 'MC-2048');

    const codeSnap = await db.collection('patientAccessCodes').doc('SMR-SPOF-01').get();
    assert.strictEqual(codeSnap.data().linkedUid, 'real_caller_uid');
    assert.strictEqual(codeSnap.data().caregiverId, 'real_cg_uid');

    const realSession = await db.collection('patientSessions').doc('real_caller_uid').get();
    assert.strictEqual(realSession.exists, true);
    assert.strictEqual(realSession.data().anonymousUid, 'real_caller_uid');
    assert.strictEqual(realSession.data().patientId, 'MC-2048');

    const spoofedSession = await db.collection('patientSessions').doc('spoofed_uid').get();
    assert.strictEqual(spoofedSession.exists, false);
  });

  it('9. Failed transactions leave code, session, and patient documents completely unmodified', async () => {
    // Case A: Expired code failure leaves code unlinked and creates no session
    await db.collection('patientAccessCodes').doc('SMR-FAIL-01').set({
      code: 'SMR-FAIL-01',
      patientId: 'MC-2048',
      caregiverId: 'cg_mohak_01',
      isActive: true,
      isLinked: false,
      expiresAtTimestamp: admin.firestore.Timestamp.fromDate(new Date(Date.now() - 10_000)),
    });

    await assert.rejects(
      () => verifyAndLinkPatientCode.run({
        auth: { uid: 'fail_caller_1', token: {} },
        data: { code: 'SMR-FAIL-01' },
      }),
      (err) => err.code === 'failed-precondition'
    );

    const failedCodeSnap = await db.collection('patientAccessCodes').doc('SMR-FAIL-01').get();
    assert.strictEqual(failedCodeSnap.data().isLinked, false);
    assert.strictEqual(failedCodeSnap.data().linkedUid, undefined);
    const failedSessionSnap = await db.collection('patientSessions').doc('fail_caller_1').get();
    assert.strictEqual(failedSessionSnap.exists, false);

    // Case B: Session rebinding attempt leaves both the new code and existing session intact
    await db.collection('patientSessions').doc('bound_device_uid').set({
      patientId: 'MC-1000',
      code: 'SMR-ORIG-01',
      anonymousUid: 'bound_device_uid',
      isLinked: true,
    });
    await db.collection('patientAccessCodes').doc('SMR-RBND-01').set({
      code: 'SMR-RBND-01',
      patientId: 'MC-2048',
      caregiverId: 'cg_mohak_01',
      isActive: true,
      isLinked: false,
      expiresAtTimestamp: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 86_400_000)),
    });

    await assert.rejects(
      () => verifyAndLinkPatientCode.run({
        auth: { uid: 'bound_device_uid', token: {} },
        data: { code: 'SMR-RBND-01' },
      }),
      (err) => err.code === 'permission-denied'
    );

    const rebindCodeSnap = await db.collection('patientAccessCodes').doc('SMR-RBND-01').get();
    assert.strictEqual(rebindCodeSnap.data().isLinked, false);
    assert.strictEqual(rebindCodeSnap.data().linkedUid, undefined);

    const boundSessionSnap = await db.collection('patientSessions').doc('bound_device_uid').get();
    assert.strictEqual(boundSessionSnap.data().patientId, 'MC-1000');
    assert.strictEqual(boundSessionSnap.data().code, 'SMR-ORIG-01');
  });
});
