// Behind an AWS ALB with an "authenticate-cognito" (or OIDC) rule, the ALB adds
// x-amzn-oidc-data: a JWT signed by the ALB (ES256, base64url with padding).
// AWS: verify the signature and the signer (ALB ARN) before using any claim.
// https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html
import crypto from 'node:crypto';

const b64url = s => Buffer.from(s, 'base64url');

// The ALB's public keys by key id (they do not change).
export function albKeyFetcher(region, fetchImpl = fetch) {
  const keys = new Map();
  return async kid => {
    if (keys.has(kid)) return keys.get(kid);
    const res = await fetchImpl(`https://public-keys.auth.elb.${region}.amazonaws.com/${kid}`);
    if (!res.ok) return null;
    const pem = await res.text();
    keys.set(kid, pem);
    return pem;
  };
}

// -> { sub, name } of the signed-in user, or null (anything wrong: no access)
export async function verifyAlbJwt(jwt, { arn, keyOf, now = Date.now() }) {
  if (!jwt) return null;
  const [h, p, s, extra] = String(jwt).split('.');
  if (!h || !p || !s || extra !== undefined) return null;
  let header, claims;
  try { header = JSON.parse(b64url(h).toString()); } catch { return null; }
  if (!header || header.alg !== 'ES256' || !arn || header.signer !== arn) return null;
  if (!/^[A-Za-z0-9-]{1,128}$/.test(String(header.kid))) return null;
  const pem = await keyOf(header.kid);
  if (!pem) return null;
  // the signature covers the header and payload exactly as received
  let ok = false;
  try { ok = crypto.verify('sha256', Buffer.from(h + '.' + p), { key: pem, dsaEncoding: 'ieee-p1363' }, b64url(s)); } catch { return null; }
  if (!ok) return null;
  try { claims = JSON.parse(b64url(p).toString()); } catch { return null; }
  if (!claims || !claims.exp || claims.exp * 1000 < now || typeof claims.sub !== 'string' || !claims.sub) return null;
  return { sub: claims.sub, name: claims.name || claims.email || claims.preferred_username || claims.sub };
}
