// tests/email_delivery_test.mjs
// Focused regression suite for mail fail-closed behavior (routes/auth.js +
// lib/email.js): honest NOT_INTEGRATED without keys, identical answers for
// unknown addresses, and 503 (never fake success) when the provider fails.

import assert from 'node:assert/strict';
import { createGateway, createRunner } from './lib/harness.mjs';

const t = createRunner('Email Delivery Fail-Closed');

// Intercepts Resend calls so the suite never reaches the network and can read what would be sent.
function stubResend(status = 200) {
  const sent = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://api.resend.com/')) {
      sent.push({ headers: init.headers, body: JSON.parse(init.body), signal: init.signal });
      return new Response(status === 200 ? '{"id":"em_test"}' : '{"message":"API key is invalid"}', { status });
    }
    return orig(url, init);
  };
  return { sent, restore: () => { globalThis.fetch = orig; } };
}
const MAIL_ENV = { RESEND_API_KEY: 're_test_key', EMAIL_FROM: 'OLMOA <no-reply@olmoa.com>' };
const PW = 'DevPass!2026#';

const BASE_ENV = {
  JWT_SECRET: 'e2e-secret-0123456789abcdefghijklmnopqrstu',
  ENVIRONMENT: 'development',
  PAYMENT_MODE: 'sandbox'
};

await t.test('1. unconfigured provider answers honestly and never enumerates', async () => {
  const g = await createGateway({ seedFiles: ['migrations/dev/seed_local_dev.sql'], env: BASE_ENV });
  const known = await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'admin@openmarket.com' } });
  assert.equal(known.status, 200);
  assert.equal(known.json.success, true);
  assert.equal(known.json.email_delivery, 'NOT_INTEGRATED');
  const unknown = await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'nobody-xyz@example.com' } });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.message, known.json.message);
  assert.equal(unknown.json.email_delivery, known.json.email_delivery);
  assert.equal(unknown.json.dev_reset_token, undefined);
});

await t.test('2. configured provider never reports fake success on failure', async () => {
  const g = await createGateway({ seedFiles: ['migrations/dev/seed_local_dev.sql'], env: { ...BASE_ENV, ...MAIL_ENV } });
  const stub = stubResend(401);
  try {
    const r = await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'admin@openmarket.com' } });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'EMAIL_SEND_FAILED');
    assert.notEqual(r.json.email_delivery, 'SENT');
    assert.equal(stub.sent.length, 1, 'provider was actually called');
  } finally { stub.restore(); }
});

await t.test('3. reset + verify token round-trip still works end to end', async () => {
  const g = await createGateway({ seedFiles: ['migrations/dev/seed_local_dev.sql'], env: BASE_ENV });
  const fp = await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'admin@openmarket.com' } });
  assert.ok(fp.json.dev_reset_token, 'dev token exposed in development');
  const reset = await g.call('/api/v1/auth/reset-password', {
    method: 'POST',
    body: { token: fp.json.dev_reset_token, new_password: 'NewPass!2026#x' }
  });
  assert.equal(reset.status, 200);
  const reuse = await g.call('/api/v1/auth/reset-password', {
    method: 'POST',
    body: { token: fp.json.dev_reset_token, new_password: 'NewPass!2026#y' }
  });
  assert.equal(reuse.status, 400, 'one-time token cannot be reused');
});

await t.test('4. /health readiness reports the real email delivery state', async () => {
  const off = await createGateway({ seedFiles: ['migrations/dev/seed_local_dev.sql'], env: BASE_ENV });
  const hOff = await off.call('/health');
  assert.equal(hOff.status, 200);
  assert.equal(hOff.json.readiness.email_delivery, 'NOT_INTEGRATED');
  const on = await createGateway({
    seedFiles: ['migrations/dev/seed_local_dev.sql'],
    env: { ...BASE_ENV, RESEND_API_KEY: 're_test_key', EMAIL_FROM: 'noreply@olmoa.com' }
  });
  const hOn = await on.call('/health');
  assert.equal(hOn.status, 200);
  assert.equal(hOn.json.readiness.email_delivery, 'RESEND');
});

await t.test('5. reset mail carries a plain-text part, reply-to, timeout and the escaped link', async () => {
  const g = await createGateway({
    seedFiles: ['migrations/dev/seed_local_dev.sql'],
    env: { ...BASE_ENV, ...MAIL_ENV, EMAIL_REPLY_TO: 'cs@olmoa.com', PUBLIC_STOREFRONT_URL: 'https://olmoa.com/' }
  });
  const stub = stubResend();
  try {
    const r = await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'customer@example.com' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.email_delivery, 'SENT');
    assert.equal(stub.sent.length, 1);
    const { body, headers, signal } = stub.sent[0];
    assert.equal(headers.Authorization, 'Bearer re_test_key');
    assert.deepEqual(body.to, ['customer@example.com']);
    assert.equal(body.from, MAIL_ENV.EMAIL_FROM);
    assert.deepEqual(body.reply_to, ['cs@olmoa.com']);
    assert.ok(signal, 'request has a timeout signal');
    const link = body.text.match(/https:\/\/olmoa\.com\/forgot-password\?token=[0-9a-f]+/);
    assert.ok(link, `text part carries the reset link: ${body.text}`);
    assert.ok(body.html.includes(`href="${link[0]}"`), 'html button points at the same link');
    assert.match(body.html, /<html lang="ko">/);
    assert.match(body.subject, /비밀번호 재설정/);
  } finally { stub.restore(); }
});

await t.test('6. one reset mail per account per minute; throttled and unknown answers look identical', async () => {
  const g = await createGateway({ seedFiles: ['migrations/dev/seed_local_dev.sql'], env: { ...BASE_ENV, ...MAIL_ENV } });
  const stub = stubResend();
  try {
    const first = await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'customer@example.com' } });
    const again = await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'customer@example.com' } });
    const unknown = await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'nobody-xyz@example.com' } });
    assert.equal(stub.sent.length, 1, 'second request within a minute sends nothing');
    for (const r of [again, unknown]) {
      assert.equal(r.status, first.status);
      assert.equal(r.json.message, first.json.message);
      assert.equal(r.json.email_delivery, first.json.email_delivery);
    }
    const n = g.db.prepare("SELECT COUNT(*) c FROM password_reset_tokens WHERE user_id = 'u_customer_001'").get().c;
    assert.equal(n, 1, 'throttled request issues no token');
    // Hourly cap: three mails in the last hour (older than a minute) block the fourth.
    g.db.prepare("UPDATE password_reset_tokens SET created_at = datetime('now', '-10 minutes')").run();
    await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'customer@example.com' } });
    g.db.prepare("UPDATE password_reset_tokens SET created_at = datetime('now', '-5 minutes') WHERE created_at > datetime('now', '-1 minute')").run();
    await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'customer@example.com' } });
    g.db.prepare("UPDATE password_reset_tokens SET created_at = datetime('now', '-3 minutes') WHERE created_at > datetime('now', '-1 minute')").run();
    assert.equal(stub.sent.length, 3);
    await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'customer@example.com' } });
    assert.equal(stub.sent.length, 3, 'fourth mail within the hour is not sent');
    g.db.prepare("UPDATE password_reset_tokens SET created_at = datetime('now', '-2 hours')").run();
    await g.call('/api/v1/auth/forgot-password', { method: 'POST', body: { email: 'customer@example.com' } });
    assert.equal(stub.sent.length, 4, 'cap resets after an hour');
  } finally { stub.restore(); }
});

await t.test('7. verification mail: skipped when already verified, 429 on a rapid resend', async () => {
  const g = await createGateway({ seedFiles: ['migrations/dev/seed_local_dev.sql'], env: { ...BASE_ENV, ...MAIL_ENV } });
  const stub = stubResend();
  try {
    const login = await g.call('/api/v1/auth/login', { method: 'POST', body: { email: 'customer@example.com', password: PW, role: 'CUSTOMER' } });
    assert.equal(login.status, 200, login.text);
    const token = login.json.token;
    const done = await g.call('/api/v1/auth/send-verification', { method: 'POST', token });
    assert.equal(done.status, 200);
    assert.equal(done.json.already_verified, true);
    assert.equal(stub.sent.length, 0, 'verified account gets no mail');
    g.db.prepare("UPDATE users SET email_verified = 0 WHERE id = 'u_customer_001'").run();
    const first = await g.call('/api/v1/auth/send-verification', { method: 'POST', token });
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.email_delivery, 'SENT');
    assert.match(stub.sent[0].body.text, /\/verify-email\?token=[0-9a-f]+/);
    const again = await g.call('/api/v1/auth/send-verification', { method: 'POST', token });
    assert.equal(again.status, 429);
    assert.equal(again.json.code, 'EMAIL_THROTTLED');
    assert.equal(stub.sent.length, 1);
  } finally { stub.restore(); }
});

t.finish();
