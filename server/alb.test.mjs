// Sign-in behind an AWS ALB (TRUST_ALB_HEADERS=1): the x-amzn-oidc-data JWT
// is used only when the ALB signed it (REVIEW.md: unit tests for the ALB JWT).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyAlbJwt, albKeyFetcher } from './alb.mjs';

const ARN = 'arn:aws:elasticloadbalancing:ap-northeast-1:000000000000:loadbalancer/app/test/abc';
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = publicKey.export({ type: 'spki', format: 'pem' });
const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
const NOW = Date.UTC(2026, 11, 14);
// base64url with padding, as the ALB writes it
const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url') + '='.repeat((3 - (JSON.stringify(o).length % 3)) % 3);
function jwt({ header = {}, claims = {}, key = privateKey } = {}) {
  const h = enc({ alg: 'ES256', kid: 'k-1', signer: ARN, typ: 'JWT', ...header });
  const p = enc({ sub: 'user-1', name: 'Alice', exp: NOW / 1000 + 60, ...claims });
  const s = crypto.sign('sha256', Buffer.from(h + '.' + p), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${h}.${p}.${s}`;
}
const keyOf = async kid => (kid === 'k-1' ? PEM : null);
const check = (t, opts = {}) => verifyAlbJwt(t, { arn: ARN, keyOf, now: NOW, ...opts });

test('ALB: a token the ALB signed gives the user; the name falls back to the e-mail', async () => {
  assert.deepEqual(await check(jwt()), { sub: 'user-1', name: 'Alice' });
  assert.deepEqual(await check(jwt({ claims: { name: undefined, email: 'a@example.com' } })), { sub: 'user-1', name: 'a@example.com' });
});

test('ALB: anything not signed by this ALB, expired or broken gives no access', async () => {
  const good = jwt();
  const [h, p, s] = good.split('.');
  const forged = enc({ sub: 'admin', name: 'Admin', exp: NOW / 1000 + 60 });
  const cases = {
    'no token': '',
    'another key': jwt({ key: other }),
    'another ALB': jwt({ header: { signer: ARN + 'x' } }),
    'another algorithm': jwt({ header: { alg: 'none' } }),
    'unknown key id': jwt({ header: { kid: 'k-2' } }),
    'odd key id': jwt({ header: { kid: '../../x' } }),
    'expired': jwt({ claims: { exp: NOW / 1000 - 1 } }),
    'no expiry': jwt({ claims: { exp: undefined } }),
    'no subject': jwt({ claims: { sub: '' } }),
    'payload swapped': `${h}.${forged}.${s}`,
    'signature cut': `${h}.${p}.${s.slice(0, 20)}`,
    'header not JSON': `${Buffer.from('{').toString('base64url')}.${p}.${s}`,
    'four parts': good + '.x',
    'two parts': `${h}.${p}`,
  };
  for (const [why, t] of Object.entries(cases)) assert.equal(await check(t), null, why);
  // no ARN configured: nothing is trusted
  assert.equal(await check(good, { arn: '' }), null);
});

test('ALB: public keys are fetched from the region once per key id', async () => {
  const urls = [];
  const fetchImpl = async url => { urls.push(url); return { ok: url.endsWith('/k-1'), text: async () => PEM }; };
  const keys = albKeyFetcher('ap-northeast-1', fetchImpl);
  assert.equal(await keys('k-1'), PEM);
  assert.equal(await keys('k-1'), PEM);
  assert.equal(await keys('k-9'), null);
  assert.deepEqual(urls, ['https://public-keys.auth.elb.ap-northeast-1.amazonaws.com/k-1',
    'https://public-keys.auth.elb.ap-northeast-1.amazonaws.com/k-9']);
  assert.deepEqual(await verifyAlbJwt(jwt(), { arn: ARN, keyOf: keys, now: NOW }), { sub: 'user-1', name: 'Alice' });
});
