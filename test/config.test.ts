import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

const REQUIRED = { PUBLIC_ORIGIN: 'https://kiwoom-gw.example.com', SERVER_IP: '203.0.113.10' };

test('defaults: localhost only, official Kiwoom hosts', () => {
  const c = loadConfig(REQUIRED);
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 8787);
  assert.equal(c.endpoints.real.rest, 'https://api.kiwoom.com');
  assert.equal(c.endpoints.real.ws, 'wss://api.kiwoom.com:10000');
  assert.equal(c.endpoints.mock.rest, 'https://mockapi.kiwoom.com');
  assert.equal(c.endpoints.mock.ws, 'wss://mockapi.kiwoom.com:10000');
});

test('admin emails are split and trimmed', () => {
  const c = loadConfig({ ...REQUIRED, ACCESS_TEAM_DOMAIN: 't.cloudflareaccess.com', ACCESS_AUD: 'a', ADMIN_EMAILS: ' a@x.com , b@y.com ,' });
  assert.deepEqual(c.access, { teamDomain: 't.cloudflareaccess.com', aud: 'a', adminEmails: ['a@x.com', 'b@y.com'] });
});

test('missing public origin or server IP refuses to start', () => {
  assert.throws(() => loadConfig({ SERVER_IP: '1.2.3.4' }), /PUBLIC_ORIGIN/);
  assert.throws(() => loadConfig({ PUBLIC_ORIGIN: 'https://x' }), /SERVER_IP/);
});

test('mail: not configured unless all three EMAIL_* are set; budget defaults', () => {
  const c = loadConfig(REQUIRED);
  assert.equal(c.email, null);
  assert.equal(c.operatorContact, null);
  assert.deepEqual(c.mailBudget, { confirm: 50, recover: 20, admin: 30, monthly: 2700 });
  const part = { EMAIL_ACCOUNT_ID: 'acc', EMAIL_API_TOKEN: 'tok', EMAIL_FROM: 'no-reply@example.com' };
  for (const missing of Object.keys(part)) {
    const env: Record<string, string> = { ...part };
    delete env[missing];
    assert.equal(loadConfig({ ...REQUIRED, ...env }).email, null, missing);
  }
  assert.equal(loadConfig({ ...REQUIRED, ...part, EMAIL_FROM: '  ' }).email, null);
  assert.deepEqual(loadConfig({ ...REQUIRED, ...part }).email, { accountId: 'acc', apiToken: 'tok', from: 'no-reply@example.com' });
});

test('mail budget and operator contact come from the environment', () => {
  const c = loadConfig({ ...REQUIRED, MAIL_DAILY_CONFIRM: '5', MAIL_DAILY_RECOVER: ' 6 ', MAIL_DAILY_ADMIN: '7', MAIL_MONTHLY: '100', OPERATOR_CONTACT: ' op@example.com ' });
  assert.deepEqual(c.mailBudget, { confirm: 5, recover: 6, admin: 7, monthly: 100 });
  assert.equal(c.operatorContact, 'op@example.com');
  assert.throws(() => loadConfig({ ...REQUIRED, MAIL_MONTHLY: 'many' }), /MAIL_MONTHLY/);
  assert.throws(() => loadConfig({ ...REQUIRED, MAIL_DAILY_ADMIN: '-1' }), /MAIL_DAILY_ADMIN/);
});

test('turnstile is null unless both keys are set', () => {
  assert.equal(loadConfig(REQUIRED).turnstile, null);
  assert.equal(loadConfig({ ...REQUIRED, TURNSTILE_SITE_KEY: 's' }).turnstile, null);
  assert.equal(loadConfig({ ...REQUIRED, TURNSTILE_SECRET_KEY: 'k' }).turnstile, null);
  assert.equal(loadConfig({ ...REQUIRED, TURNSTILE_SITE_KEY: ' ', TURNSTILE_SECRET_KEY: 'k' }).turnstile, null);
  assert.deepEqual(loadConfig({ ...REQUIRED, TURNSTILE_SITE_KEY: ' site ', TURNSTILE_SECRET_KEY: 'k' }).turnstile, { siteKey: 'site', secretKey: 'k' });
});

test('there is no setting for a server-held Kiwoom key', () => {
  const c = loadConfig({ ...REQUIRED, KIWOOM_APP_KEY: 'x', KIWOOM_SECRET_KEY: 'y' });
  assert.ok(!JSON.stringify(c).includes('"x"'));
  assert.ok(!JSON.stringify(c).includes('"y"'));
});
