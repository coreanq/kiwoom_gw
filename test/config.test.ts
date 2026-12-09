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

test('there is no setting for a server-held Kiwoom key', () => {
  const c = loadConfig({ ...REQUIRED, KIWOOM_APP_KEY: 'x', KIWOOM_SECRET_KEY: 'y' });
  assert.ok(!JSON.stringify(c).includes('"x"'));
  assert.ok(!JSON.stringify(c).includes('"y"'));
});
