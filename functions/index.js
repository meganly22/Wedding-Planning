'use strict';

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret, defineInt, defineString, defineBoolean } = require('firebase-functions/params');
const admin = require('firebase-admin');
const { beforeUserCreated, HttpsError: IdentityHttpsError } = require('firebase-functions/v2/identity');
const { validateRequest, monthKey, checkQuota, normalizeEmail } = require('./validate');

admin.initializeApp();
const db = admin.firestore();

const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
const AI_MONTHLY_LIMIT = defineInt('AI_MONTHLY_LIMIT', { default: 30 });
const AI_MODEL = defineString('AI_MODEL', { default: 'claude-sonnet-4-6' });
// Monitor mode by default: requests without a valid App Check token are logged, not rejected.
// Comma-separated emails allowed to manage invitations. Prompted for at deploy time; never committed.
const ADMIN_EMAILS = defineString('ADMIN_EMAILS');
const APP_CHECK_ENFORCE = defineBoolean('APP_CHECK_ENFORCE', { default: false });

// Reserves one unit of this user's monthly quota, or throws resource-exhausted.
async function reserveQuota(uid, limit) {
  const ref = db.collection('usage').doc(`${uid}_${monthKey(new Date())}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const count = snap.exists ? snap.data().requests || 0 : 0;
    const { allowed, remaining } = checkQuota(count, limit);
    if (!allowed) throw new HttpsError('resource-exhausted', `Monthly AI limit reached (${limit} runs). It resets next month.`);
    tx.set(ref, { uid, requests: count + 1, updated: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    return { ref, remaining };
  });
}

exports.claude = onCall(
  {
    region: 'us-central1',
    secrets: [ANTHROPIC_API_KEY],
    timeoutSeconds: 300,
    memory: '512MiB',
    maxInstances: 5,
    cors: true,
  },
  async (request) => {
    if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to use AI features.');
    const uid = request.auth.uid;
    if (request.auth.token.email_verified !== true) throw new HttpsError('permission-denied', 'Verify your email to use AI features.');

    if (!request.app) {
      if (APP_CHECK_ENFORCE.value()) throw new HttpsError('failed-precondition', 'App verification failed. Reload the page and try again.');
      console.warn('App Check: request without a valid token', { uid });
    }

    let input;
    try {
      input = validateRequest(request.data);
    } catch (e) {
      throw new HttpsError('invalid-argument', e.message);
    }

    // Only editors of the wedding may spend AI quota on it.
    const member = await db.doc(`weddings/${input.weddingId}/members/${uid}`).get();
    if (!member.exists || member.data().role !== 'editor') {
      throw new HttpsError('permission-denied', 'Only editors can use AI features.');
    }

    const { ref, remaining } = await reserveQuota(uid, AI_MONTHLY_LIMIT.value());

    let res;
    try {
      res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': ANTHROPIC_API_KEY.value(),
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: AI_MODEL.value(),
          max_tokens: input.maxTokens,
          system: input.system,
          messages: [{ role: 'user', content: input.content }],
        }),
      });
    } catch (e) {
      await ref.update({ requests: admin.firestore.FieldValue.increment(-1) }).catch(() => {});
      throw new HttpsError('unavailable', 'Could not reach the AI service. Try again.');
    }

    if (!res.ok) {
      await ref.update({ requests: admin.firestore.FieldValue.increment(-1) }).catch(() => {});
      const err = await res.json().catch(() => ({}));
      console.error('Anthropic error', res.status, JSON.stringify(err).slice(0, 500));
      throw new HttpsError('internal', res.status === 429 ? 'The AI service is busy. Try again shortly.' : 'The AI service returned an error.');
    }

    const body = await res.json();
    const block = (body.content || []).find((b) => b.type === 'text');
    if (!block || typeof block.text !== 'string') {
      await ref.update({ requests: admin.firestore.FieldValue.increment(-1) }).catch(() => {});
      throw new HttpsError('internal', 'Empty response from the AI service. The PDF may be too large.');
    }

    const u = body.usage || {};
    await ref.update({
      inputTokens: admin.firestore.FieldValue.increment(u.input_tokens || 0),
      outputTokens: admin.firestore.FieldValue.increment(u.output_tokens || 0),
    }).catch(() => {});

    return { text: block.text, remaining };
  }
);

// ── Invitations ────────────────────────────────────────────────────────────────
function adminEmails() {
  return ADMIN_EMAILS.value().split(',').map(normalizeEmail).filter(Boolean);
}

function requireAdmin(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const email = normalizeEmail(request.auth.token.email);
  if (request.auth.token.email_verified !== true || !email || !adminEmails().includes(email)) {
    throw new HttpsError('permission-denied', 'Not allowed.');
  }
}

const adminOpts = { region: 'us-central1', cors: true, maxInstances: 3 };

exports.createInvite = onCall(adminOpts, async (request) => {
  requireAdmin(request);
  const email = normalizeEmail(request.data && request.data.email);
  if (!email) throw new HttpsError('invalid-argument', 'Enter a valid email address.');
  const canCreate = !(request.data && request.data.canCreate === false);
  await db.doc(`allowedEmails/${email}`).set({
    canCreate,
    invitedBy: request.auth.uid,
    created: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { email, canCreate };
});

exports.revokeInvite = onCall(adminOpts, async (request) => {
  requireAdmin(request);
  const email = normalizeEmail(request.data && request.data.email);
  if (!email) throw new HttpsError('invalid-argument', 'Invalid email.');
  await db.doc(`allowedEmails/${email}`).delete();
  return { email };
});

exports.listInvites = onCall(adminOpts, async (request) => {
  requireAdmin(request);
  const snap = await db.collection('allowedEmails').limit(500).get();
  const rows = snap.docs.map((d) => ({
    email: d.id,
    canCreate: d.data().canCreate !== false,
    created: d.data().created ? d.data().created.toMillis() : 0,
    accepted: false,
  }));
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const res = await admin.auth().getUsers(chunk.map((r) => ({ email: r.email })));
    const found = new Set(res.users.map((u) => (u.email || '').toLowerCase()));
    chunk.forEach((r) => { r.accepted = found.has(r.email); });
  }
  rows.sort((a, b) => b.created - a.created);
  return { invites: rows };
});

// Rejects account creation for any email that has not been invited (requires Identity Platform).
exports.gateSignup = beforeUserCreated({ region: 'us-central1' }, async (event) => {
  const email = normalizeEmail(event.data && event.data.email);
  if (email) {
    if (adminEmails().includes(email)) return;
    const snap = await db.doc(`allowedEmails/${email}`).get();
    if (snap.exists) return;
  }
  throw new IdentityHttpsError('permission-denied',
    'Wedding Planner is invite-only. Sign up with the email address you were invited at, or ask for an invitation.');
});
