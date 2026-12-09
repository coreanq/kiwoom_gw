import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type KeyLike } from 'jose';
import { makeAccessVerifier } from '../src/access.ts';

const TEAM = 'myteam.cloudflareaccess.com';
const AUD = 'aud-123';

async function keys() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  return { privateKey, jwks: createLocalJWKSet({ keys: [jwk] }) };
}

async function sign(privateKey: KeyLike | Uint8Array, claims: Record<string, unknown>, opts: { aud?: string; iss?: string; exp?: string } = {}) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss ?? `https://${TEAM}`)
    .setAudience(opts.aud ?? AUD)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(privateKey);
}

const CFG = { teamDomain: TEAM, aud: AUD, adminEmails: ['boss@example.com'] };

test('valid Access JWT for an allowed email returns that email', async () => {
  const { privateKey, jwks } = await keys();
  const verify = makeAccessVerifier(CFG, jwks);
  assert.equal(await verify(await sign(privateKey, { email: 'Boss@Example.com' })), 'boss@example.com');
});

test('missing JWT, wrong audience, wrong issuer, expired or unlisted email → null', async () => {
  const { privateKey, jwks } = await keys();
  const verify = makeAccessVerifier(CFG, jwks);
  assert.equal(await verify(undefined), null);
  assert.equal(await verify('not-a-jwt'), null);
  assert.equal(await verify(await sign(privateKey, { email: 'boss@example.com' }, { aud: 'other' })), null);
  assert.equal(await verify(await sign(privateKey, { email: 'boss@example.com' }, { iss: 'https://evil.cloudflareaccess.com' })), null);
  assert.equal(await verify(await sign(privateKey, { email: 'boss@example.com' }, { exp: '-1m' })), null);
  assert.equal(await verify(await sign(privateKey, { email: 'someone@example.com' })), null);
});

test('JWT signed by another key is rejected', async () => {
  const { jwks } = await keys();
  const other = await keys();
  const verify = makeAccessVerifier(CFG, jwks);
  assert.equal(await verify(await sign(other.privateKey, { email: 'boss@example.com' })), null);
});

test('missing configuration fails closed even with a valid token', async () => {
  const { privateKey, jwks } = await keys();
  const jwt = await sign(privateKey, { email: 'boss@example.com' });
  assert.equal(await makeAccessVerifier({ ...CFG, aud: '' }, jwks)(jwt), null);
  assert.equal(await makeAccessVerifier({ ...CFG, teamDomain: '' }, jwks)(jwt), null);
  assert.equal(await makeAccessVerifier({ ...CFG, adminEmails: [] }, jwks)(jwt), null);
});
