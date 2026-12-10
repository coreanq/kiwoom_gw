import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Store } from '../src/store.ts';
import { KiwoomClient } from '../src/kiwoom/client.ts';
import { OrderLog } from '../src/audit.ts';
import { createApp } from '../src/app.ts';
import { ENDPOINTS, FakeKiwoom } from './helpers.ts';

const ORIGIN = 'https://gw.test';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-client-'));
  const store = new Store(join(dir, 'users.json'));
  const fake = new FakeKiwoom();
  const app = createApp({
    store, client: new KiwoomClient(ENDPOINTS, fake.fetch), orderLog: new OrderLog(join(dir, 'orders.jsonl')),
    admin: { verify: async () => null }, site: { publicOrigin: ORIGIN, serverIp: '203.0.113.10' },
  });
  const user = store.createUser({ name: '홍길동', mode: 'mock', permissions: ['info', 'balance', 'buy', 'sell', 'condition'] });
  const { token } = store.redeemInvite(store.createInvite(user.id))!;
  return { dir, app, fake, token };
}

test('the ready-made client is served at /kiwoom_gw.py with every function the agent needs', async () => {
  const { app } = setup();
  const r = await app.request('/kiwoom_gw.py');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /text\/plain.*utf-8/i);
  const py = await r.text();
  assert.ok(py.includes(`BASE = "${ORIGIN}/api"`));
  for (const fn of ['me', 'stock', 'balance', 'buy', 'sell', 'conditions', 'condition_search']) {
    assert.match(py, new RegExp(`^def ${fn}\\(`, 'm'), `defines ${fn}()`);
  }
  assert.ok(py.includes('KIWOOM_GW_CREDENTIAL'), 'reads the one combined secret from the environment');
  assert.ok(!/x-kiwoom/i.test(py), 'sends no separate Kiwoom headers');
  assert.ok(!py.includes('203.0.113.10'), 'does not carry the server IP');
});

function findPython(): string | null {
  for (const cmd of ['python3', 'python']) {
    try {
      execFileSync(cmd, ['--version'], { stdio: 'ignore' });
      return cmd;
    } catch {
      // 다음 후보
    }
  }
  return null;
}

const python = findPython();

test('the client works end to end against the server (one combined secret, order preview only)', { skip: python ? false : 'python not installed' }, async () => {
  const { dir, app, token } = setup();
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const py = (await (await app.request('/kiwoom_gw.py')).text()).replace(`BASE = "${ORIGIN}/api"`, `BASE = "http://127.0.0.1:${port}/api"`);
    const file = join(dir, 'kiwoom_gw.py');
    writeFileSync(file, py);
    const run = (args: string[], credential?: string) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) => {
        const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8' };
        delete env.KIWOOM_GW_CREDENTIAL;
        if (credential !== undefined) env.KIWOOM_GW_CREDENTIAL = credential;
        execFile(python!, [file, ...args], { env }, (e, out, err) =>
          resolve({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, out: String(out), err: String(err) }));
      });
    const cred = `${token}.APPKEY-1.SECRET-1`;

    const me = await run(['me'], cred);
    assert.equal(me.code, 0, me.err);
    assert.equal(JSON.parse(me.out).name, '홍길동');

    const preview = await run(['buy', '005930', '1'], cred);
    assert.equal(preview.code, 0, preview.err);
    assert.equal(JSON.parse(preview.out).preview, true);

    const missing = await run(['me']);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /KIWOOM_GW_CREDENTIAL/);

    const wrong = await run(['me'], 'kgw_wrong.APPKEY-1.SECRET-1');
    assert.equal(wrong.code, 1);
    assert.ok(JSON.parse(wrong.out).error);
    assert.ok(!wrong.out.includes('SECRET-1') && !wrong.err.includes('SECRET-1'), 'never prints the secret');

    const usage = await run(['buy', '005930', 'ten'], cred);
    assert.equal(usage.code, 2);
  } finally {
    server.close();
  }
});
