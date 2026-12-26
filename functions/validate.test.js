'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { validateRequest, checkQuota, monthKey, normalizeEmail, HARD_MAX_TOKENS } = require('./validate');

const ok = { weddingId: 'abc-123', system: 'sys', user: 'hello', maxTokens: 100 };

test('accepts string input', () => {
  const r = validateRequest(ok);
  assert.deepStrictEqual(r.content, [{ type: 'text', text: 'hello' }]);
  assert.strictEqual(r.maxTokens, 100);
});
test('accepts text + pdf blocks and strips unknown fields', () => {
  const r = validateRequest({ ...ok, user: [
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'QUJD', extra: 1 }, cache_control: {} },
    { type: 'text', text: 'x' }] });
  assert.strictEqual(r.content.length, 2);
  assert.strictEqual(r.content[0].cache_control, undefined);
  assert.strictEqual(r.content[0].source.extra, undefined);
});
test('rejects bad wedding ids', () => {
  for (const w of ['', 'a/b', '../x', 5, null, 'a'.repeat(101)]) assert.throws(() => validateRequest({ ...ok, weddingId: w }));
});
test('rejects non-pdf documents, image blocks, and tool blocks', () => {
  assert.throws(() => validateRequest({ ...ok, user: [{ type: 'document', source: { type: 'base64', media_type: 'text/html', data: 'x' } }] }));
  assert.throws(() => validateRequest({ ...ok, user: [{ type: 'image', source: {} }] }));
  assert.throws(() => validateRequest({ ...ok, user: [{ type: 'document', source: { type: 'url', url: 'http://x' } }] }));
});
test('caps max tokens and defaults bad values', () => {
  assert.strictEqual(validateRequest({ ...ok, maxTokens: 999999 }).maxTokens, HARD_MAX_TOKENS);
  assert.strictEqual(validateRequest({ ...ok, maxTokens: 'x' }).maxTokens, 5000);
});
test('rejects empty/oversized input', () => {
  assert.throws(() => validateRequest({ ...ok, user: '  ' }));
  assert.throws(() => validateRequest({ ...ok, user: [] }));
  assert.throws(() => validateRequest({ ...ok, system: 'x'.repeat(8001) }));
  assert.throws(() => validateRequest(null));
});
test('quota allows until the limit then blocks', () => {
  assert.deepStrictEqual(checkQuota(0, 30), { allowed: true, remaining: 29 });
  assert.deepStrictEqual(checkQuota(29, 30), { allowed: true, remaining: 0 });
  assert.strictEqual(checkQuota(30, 30).allowed, false);
});
test('monthKey is YYYY-MM in UTC', () => {
  assert.strictEqual(monthKey(new Date('2026-12-31T23:59:59Z')), '2026-12');
});

test('normalizeEmail lowercases/trims valid addresses', () => {
  assert.strictEqual(normalizeEmail('  Jane.Doe+x@Gmail.COM '), 'jane.doe+x@gmail.com');
});
test('normalizeEmail rejects unsafe or malformed input', () => {
  for (const e of ['', 'nope', 'a@b', 'a b@c.com', 'a/b@c.com', 'a@b/c.com', "a'@b.com", '<a>@b.com', 5, null, undefined, 'a'.repeat(250) + '@b.com'])
    assert.strictEqual(normalizeEmail(e), null, String(e));
});
