// A stand-in Pocket ID for the tests: the whole sign-in trip with PKCE, one-use renewal tokens, and signing out.
import http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export const listen = (handler, port = 0) => new Promise((ok) => { const s = http.createServer(handler).listen(port, "127.0.0.1", () => ok(s)); });
export const base = (s) => `http://127.0.0.1:${s.address().port}`;
const read = async (req) => { const l = []; for await (const c of req) l.push(c); return Buffer.concat(l).toString(); };

export async function startIdp({ client = "app" } = {}) {
  const keys = await generateKeyPair("RS256"), jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map(), renewals = new Map(); // renewal token → person
  const idp = {
    person: { sub: "user-1", name: "Zoë Müller", email: "zoe@example.test" }, // who signs in next
    status: 200, // what /token answers; anything but 200 is a failure
    life: "1h", // of the next access tokens
    asked: [], // grant types /token was asked for
    hold: null, // a promise /token waits for before it answers
    async token({ sub = "user-1", aud = client, iss = idp.issuer, exp = idp.life, ...claims } = {}) {
      return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(iss).setSubject(sub).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(keys.privateKey);
    },
    renewal(person) { const t = randomUUID(); renewals.set(t, person); return t; },
    close() { server.closeAllConnections(); return new Promise((ok) => server.close(ok)); },
  };
  const tokens = async (person) => ({ token_type: "Bearer", access_token: await idp.token({ sub: person.sub }), id_token: await idp.token(person), refresh_token: idp.renewal(person) });
  const server = await listen(async (req, res) => {
    const u = new URL(req.url, "http://x"), q = u.searchParams;
    const json = (v, status = 200) => { res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }); res.end(JSON.stringify(v)); };
    const go = (to, params) => { const t = new URL(to); for (const [k, v] of Object.entries(params)) t.searchParams.set(k, v); res.writeHead(302, { Location: t.href }).end(); };
    if (u.pathname === "/.well-known/openid-configuration")
      return json({ issuer: idp.issuer, jwks_uri: `${idp.issuer}/jwks`, authorization_endpoint: `${idp.issuer}/authorize`, token_endpoint: `${idp.issuer}/token`, end_session_endpoint: `${idp.issuer}/logout` });
    if (u.pathname === "/jwks") return json({ keys: [jwk] });
    if (u.pathname === "/authorize") {
      if (q.get("client_id") !== client || q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256") return json({ error: "invalid_request" }, 400);
      if (!idp.person) return go(q.get("redirect_uri"), { error: "access_denied", error_description: "The person said no", state: q.get("state") });
      const code = randomUUID();
      codes.set(code, { person: idp.person, challenge: q.get("code_challenge"), to: q.get("redirect_uri") });
      return go(q.get("redirect_uri"), { code, state: q.get("state"), iss: idp.issuer });
    }
    if (u.pathname === "/token") {
      const f = new URLSearchParams(await read(req)), grant = f.get("grant_type");
      idp.asked.push(grant);
      await idp.hold;
      if (idp.status !== 200) return json({ error: "temporarily_unavailable" }, idp.status);
      if (f.get("client_id") !== client) return json({ error: "invalid_client" }, 401);
      if (grant === "authorization_code") {
        const c = codes.get(f.get("code"));
        codes.delete(f.get("code"));
        if (!c || c.to !== f.get("redirect_uri") || createHash("sha256").update(f.get("code_verifier") || "").digest("base64url") !== c.challenge) return json({ error: "invalid_grant" }, 400);
        return json(await tokens(c.person));
      }
      const person = renewals.get(f.get("refresh_token"));
      renewals.delete(f.get("refresh_token"));
      return person ? json(await tokens(person)) : json({ error: "invalid_grant" }, 400);
    }
    if (u.pathname === "/logout") { idp.loggedOut = Object.fromEntries(q); return go(q.get("post_logout_redirect_uri"), {}); }
    res.writeHead(404).end();
  });
  idp.issuer = base(server);
  return idp;
}
