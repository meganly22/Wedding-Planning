'use strict';

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret, defineInt, defineString, defineBoolean } = require('firebase-functions/params');
const admin = require('firebase-admin');
const { validateRequest, monthKey, checkQuota } = require('./validate');

admin.initializeApp();
const db = admin.firestore();

const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
const AI_MONTHLY_LIMIT = defineInt('AI_MONTHLY_LIMIT', { default: 30 });
const AI_MODEL = defineString('AI_MODEL', { default: 'claude-sonnet-4-6' });
// Monitor mode by default: requests without a valid App Check token are logged, not rejected.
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
