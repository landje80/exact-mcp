// OAuth voor Claude: de hele route van registreren tot een geldig token, met een nagebootste Microsoft.
// Geen netwerk of Exact nodig.
"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { registerConnectorAuth, createStore, allowedRedirect, verifyPkce } = require("../dist/connectorAuth.js");

// Alleen terug naar Claude of loopback
assert.equal(allowedRedirect("https://claude.ai/api/mcp/auth_callback"), true);
assert.equal(allowedRedirect("https://claude.com/api/mcp/auth_callback"), true);
assert.equal(allowedRedirect("http://localhost:53682/callback"), true);
assert.equal(allowedRedirect("http://claude.ai/api/mcp/auth_callback"), false); // geen http naar buiten
assert.equal(allowedRedirect("https://claude.ai.evil.com/cb"), false);
assert.equal(allowedRedirect("https://evil.com/?x=claude.ai"), false);
assert.equal(allowedRedirect("https://user@claude.ai/cb"), false);
assert.equal(allowedRedirect("niet-een-url"), false);

const verifier = crypto.randomBytes(48).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
assert.equal(verifyPkce(verifier, challenge), true);
assert.equal(verifyPkce(verifier + "x", challenge), false);
assert.equal(verifyPkce("kort", challenge), false);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connector-"));
const config = {
  tokenStorePath: path.join(dir, "tokens.json"),
  receipts: { tenantId: "t", clientId: "c", allowedUsers: ["johan@juvion.nl"] },
};
process.env.CONNECTOR_PUBLIC_URL = "https://mcp.example.test";
process.env.ENTRA_CLIENT_SECRET = "geheim";

// Nagebootste Microsoft: de "code" is het e-mailadres van wie inlogt.
const entraCalls = [];
const entra = {
  authorizeUrl: ({ state, nonce }) => `https://login.example.test/authorize?state=${state}&nonce=${nonce}`,
  userFromCode: async (args) => {
    entraCalls.push(args);
    return args.code;
  },
};

(async () => {
  const app = express();
  app.use(express.json());
  const auth = registerConnectorAuth(app, config, { entra, fetchClientMetadata: async () => null });
  assert.equal(auth.enabled, true);
  app.get("/beschermd", (req, res) => {
    const user = auth.authenticate(req);
    if (!user) return res.set("WWW-Authenticate", auth.challenge()).status(401).end();
    res.json({ user });
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p) => fetch(base + p, { redirect: "manual" });
  const form = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });

  try {
    // Ontdekking
    const unauth = await get("/beschermd");
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get("www-authenticate"), /resource_metadata="https:\/\/mcp\.example\.test\/\.well-known\/oauth-protected-resource"/);
    const prm = await (await get("/.well-known/oauth-protected-resource")).json();
    assert.equal(prm.resource, "https://mcp.example.test/mcp");
    const asm = await (await get("/.well-known/oauth-authorization-server")).json();
    assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);

    // Registratie: een vreemd redirect-adres wordt geweigerd
    const bad = await fetch(base + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.com/cb"] }) });
    assert.equal(bad.status, 400);
    const reg = await fetch(base + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) });
    assert.equal(reg.status, 201);
    const { client_id } = await reg.json();
    const redirect_uri = "https://claude.ai/api/mcp/auth_callback";

    // Authorize: zonder PKCE geen login, met een ander redirect-adres zelfs geen doorverwijzing
    const noPkce = await get(`/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent(redirect_uri)}&state=s1`);
    assert.match(noPkce.headers.get("location"), /error=invalid_request/);
    const otherRedirect = await get(`/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent("http://localhost:1/cb")}&code_challenge=${challenge}&code_challenge_method=S256`);
    assert.equal(otherRedirect.status, 400);

    async function login(user) {
      const a = await get(`/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent(redirect_uri)}&code_challenge=${challenge}&code_challenge_method=S256&state=claude-state&resource=${encodeURIComponent("https://mcp.example.test/mcp")}`);
      assert.equal(a.status, 302);
      const state = new URL(a.headers.get("location")).searchParams.get("state");
      return get(`/connector/callback?state=${state}&code=${encodeURIComponent(user)}`);
    }

    // Iemand die niet in ALLOWED_USERS staat, krijgt geen code
    const stranger = await login("iemand@elders.nl");
    assert.equal(stranger.status, 403);

    const cb = await login("johan@juvion.nl");
    assert.equal(cb.status, 302);
    const back = new URL(cb.headers.get("location"));
    assert.equal(back.origin + back.pathname, redirect_uri);
    assert.equal(back.searchParams.get("state"), "claude-state");
    const code = back.searchParams.get("code");
    assert.ok(code);
    assert.ok(entraCalls.at(-1).verifier, "ook richting Microsoft wordt PKCE gebruikt");

    // Token: verkeerde verifier faalt en verbruikt de code
    const wrong = await form("/token", { grant_type: "authorization_code", code, client_id, redirect_uri, code_verifier: crypto.randomBytes(48).toString("base64url") });
    assert.equal(wrong.status, 400);
    const reused = await form("/token", { grant_type: "authorization_code", code, client_id, redirect_uri, code_verifier: verifier });
    assert.equal(reused.status, 400, "een code werkt maar één keer");

    const cb2 = await login("johan@juvion.nl");
    const code2 = new URL(cb2.headers.get("location")).searchParams.get("code");
    const tok = await (await form("/token", { grant_type: "authorization_code", code: code2, client_id, redirect_uri, code_verifier: verifier })).json();
    assert.equal(tok.token_type, "Bearer");

    const me = await fetch(base + "/beschermd", { headers: { authorization: `Bearer ${tok.access_token}` } });
    assert.deepEqual(await me.json(), { user: "johan@juvion.nl" });

    // Tokens staan alleen als hash op schijf
    const saved = fs.readFileSync(path.join(dir, "connector-auth.json"), "utf-8");
    assert.equal(saved.includes(tok.access_token), false);
    assert.equal(saved.includes(tok.refresh_token), false);
    assert.equal(fs.statSync(path.join(dir, "connector-auth.json")).mode & 0o777, 0o600);

    // Refresh roteert: het oude refresh token werkt daarna niet meer
    const r1 = await (await form("/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id })).json();
    assert.ok(r1.access_token);
    const r2 = await form("/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id });
    assert.equal(r2.status, 400);
    // Van een andere client geen refresh
    const r3 = await form("/token", { grant_type: "refresh_token", refresh_token: r1.refresh_token, client_id: "c_ander" });
    assert.equal(r3.status, 400);

    // Wie uit ALLOWED_USERS gaat, verliest meteen de toegang
    config.receipts.allowedUsers.length = 0;
    config.receipts.allowedUsers.push("michelle@juvion.nl");
    const after = await fetch(base + "/beschermd", { headers: { authorization: `Bearer ${r1.access_token}` } });
    assert.equal(after.status, 401);
  } finally {
    server.close();
  }

  // Verlopen tokens werken niet meer
  let t = 0;
  const store = createStore(path.join(dir, "expiry.json"), () => t);
  const issued = store.issue("johan@juvion.nl", "c1");
  assert.ok(store.checkAccess(issued.access_token));
  t += 61 * 60 * 1000;
  assert.equal(store.checkAccess(issued.access_token), null);

  console.log("connector-auth: alle tests geslaagd");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
