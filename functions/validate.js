'use strict';

const MAX_SYSTEM_CHARS = 8000;
const MAX_TEXT_CHARS = 400000;
const MAX_PDF_BASE64_CHARS = 20 * 1024 * 1024;
const MAX_BLOCKS = 12;
const HARD_MAX_TOKENS = 8000;

function bad(msg) {
  const e = new Error(msg);
  e.code = 'invalid-argument';
  return e;
}

// Returns the sanitized { system, content, maxTokens } or throws an error with code 'invalid-argument'.
function validateRequest(data) {
  if (!data || typeof data !== 'object') throw bad('Missing request body.');
  const { weddingId, system, user, maxTokens } = data;

  if (typeof weddingId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(weddingId)) throw bad('Invalid wedding.');
  if (typeof system !== 'string' || !system.trim() || system.length > MAX_SYSTEM_CHARS) throw bad('Invalid system prompt.');

  let content;
  if (typeof user === 'string') {
    if (!user.trim() || user.length > MAX_TEXT_CHARS) throw bad('Invalid input text.');
    content = [{ type: 'text', text: user }];
  } else if (Array.isArray(user)) {
    if (!user.length || user.length > MAX_BLOCKS) throw bad('Invalid input blocks.');
    let textChars = 0;
    let pdfChars = 0;
    content = user.map((b) => {
      if (b && b.type === 'text' && typeof b.text === 'string') {
        textChars += b.text.length;
        return { type: 'text', text: b.text };
      }
      if (b && b.type === 'document' && b.source && b.source.type === 'base64'
          && b.source.media_type === 'application/pdf' && typeof b.source.data === 'string') {
        pdfChars += b.source.data.length;
        return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b.source.data } };
      }
      throw bad('Unsupported input block.');
    });
    if (textChars > MAX_TEXT_CHARS) throw bad('Input text is too long.');
    if (pdfChars > MAX_PDF_BASE64_CHARS) throw bad('Attached PDFs are too large.');
  } else {
    throw bad('Invalid input.');
  }

  let max = Number(maxTokens);
  if (!Number.isFinite(max) || max < 1) max = 5000;
  max = Math.min(Math.floor(max), HARD_MAX_TOKENS);

  return { weddingId, system, content, maxTokens: max };
}

function monthKey(date) {
  return date.toISOString().slice(0, 7);
}

// Pure quota decision used inside a Firestore transaction.
function checkQuota(currentCount, limit) {
  return { allowed: currentCount < limit, remaining: Math.max(0, limit - currentCount - 1) };
}

// Lowercased, trimmed email, or null if it is not a plain address safe to use as a Firestore doc ID.
function normalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const e = raw.trim().toLowerCase();
  if (e.length > 254) return null;
  if (!/^[^\s@'"<>\\\/]+@[^\s@'"<>\\\/]+\.[^\s@'"<>\\\/]+$/.test(e)) return null;
  return e;
}

module.exports = { validateRequest, monthKey, checkQuota, normalizeEmail, HARD_MAX_TOKENS };
