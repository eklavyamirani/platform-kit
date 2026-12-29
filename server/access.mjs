// Who may reach the files: the page's own access token, checked as PostgREST checks it for /api. It must be signed by the
// platform's Pocket ID (its JWKS), with iss = issuer and aud = audience (this app's client, so another app's token, or
// Claude's for the same app, is refused), and unexpired.
import { createRemoteJWKSet, jwtVerify } from "jose";

export class AccessError extends Error {}

export class PageAccess {
  constructor({ issuer, audience }, { fetchImpl = fetch } = {}) {
    Object.assign(this, { issuer, audience, fetch: fetchImpl, jwks: null });
  }

  async keys() {
    if (!this.jwks) {
      const r = await this.fetch(this.issuer.replace(/\/+$/, "") + "/.well-known/openid-configuration");
      if (!r.ok) throw new Error(`discovery: ${r.status}`);
      const { jwks_uri } = await r.json();
      if (!jwks_uri) throw new Error("discovery: no jwks_uri");
      this.jwks = createRemoteJWKSet(new URL(jwks_uri));
    }
    return this.jwks;
  }

  // → { iss, sub }. AccessError: the token is no good. Anything else: it couldn't be checked now
  async verify(authorization) {
    const m = /^Bearer\s+([A-Za-z0-9_\-.]+)$/.exec(authorization || "");
    if (!m) throw new AccessError("no bearer token");
    const keys = await this.keys();
    let payload;
    try {
      ({ payload } = await jwtVerify(m[1], keys, { issuer: this.issuer, audience: this.audience, algorithms: ["RS256", "ES256", "EdDSA", "PS256"] }));
    } catch (e) {
      if (!e.code || e.code === "ERR_JWKS_TIMEOUT" || e.code === "ERR_JOSE_GENERIC") throw e; // the keys couldn't be fetched
      throw new AccessError(`token refused: ${e.code}`);
    }
    if (!payload.sub) throw new AccessError("token has no subject");
    return { iss: payload.iss, sub: payload.sub };
  }
}
