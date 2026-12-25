// OAuth 2.1 voor Claude (en andere MCP-clients) op /mcp, naast de bestaande X-API-Key.
// Alleen in dist/ (CommonJS); src/ bevat deze module bewust niet.
//
// Werking: deze server is zelf de autorisatieserver voor /mcp. Wie inlogt, gaat via
// Microsoft (Entra) en moet in ALLOWED_USERS staan. Claude krijgt daarna een eigen,
// kortlevend toegangstoken van deze server; Entra-tokens gaan nooit naar Claude.
//
// Routes (alleen actief als CONNECTOR_PUBLIC_URL, ENTRA_TENANT_ID, ENTRA_CLIENT_ID,
// ENTRA_CLIENT_SECRET en ALLOWED_USERS gezet zijn):
//   GET  /.well-known/oauth-protected-resource[/mcp]  (RFC 9728)
//   GET  /.well-known/oauth-authorization-server       (RFC 8414)
//   POST /register        dynamische clientregistratie (RFC 7591), alleen bekende redirect-adressen
//   GET  /authorize       start: controleert client en PKCE, stuurt door naar Microsoft
//   GET  /connector/callback  terug van Microsoft: controleert gebruiker, geeft code aan de client
//   POST /token           code of refresh token -> toegangstoken (PKCE S256 verplicht)
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");

const ACCESS_TTL_MS = 60 * 60 * 1000; // 1 uur
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dagen, roteert bij elk gebruik
const CODE_TTL_MS = 5 * 60 * 1000;
const LOGIN_TTL_MS = 10 * 60 * 1000;
const MAX_CLIENTS = 50;

// Alleen terugsturen naar Claude of naar een lokale client (Claude Code). Zo kan een
// geregistreerde client met een eigen redirect-adres niets wegsluizen.
const ALLOWED_REDIRECT_HOSTS = ["claude.ai", "claude.com"];
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Client ID Metadata Documents (CIMD) worden alleen opgehaald van deze hosts.
const ALLOWED_CIMD_HOSTS = ["claude.ai", "claude.com", "anthropic.com"];

const sha256 = (s) => crypto.createHash("sha256").update(s).digest();
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const random = (n = 32) => b64url(crypto.randomBytes(n));
const hashToken = (t) => b64url(sha256(t));

const hostMatches = (host, allowed) => allowed.some((h) => host === h || host.endsWith(`.${h}`));

/** Mag deze client hierheen terugsturen? https naar Claude, of http(s) naar loopback. */
function allowedRedirect(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (LOOPBACK.has(u.hostname)) return u.protocol === "http:" || u.protocol === "https:";
  return u.protocol === "https:" && hostMatches(u.hostname, ALLOWED_REDIRECT_HOSTS);
}

/** PKCE S256: base64url(sha256(verifier)) moet de challenge zijn. Constant-time vergelijking. */
function verifyPkce(verifier, challenge) {
  if (typeof verifier !== "string" || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(b64url(sha256(verifier)));
  const b = Buffer.from(String(challenge ?? ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Opslag van clients en tokens (alleen hashes) in één bestand met rechten 600. */
function createStore(file, now = Date.now) {
  const load = () => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch {
      return { clients: {}, access: {}, refresh: {} };
    }
  };
  const save = (s) => {
    const t = now();
    for (const kind of ["access", "refresh"]) for (const [k, v] of Object.entries(s[kind])) if (v.expiresAt < t) delete s[kind][k];
    fs.writeFileSync(file, JSON.stringify(s), { mode: 0o600 });
  };
  return {
    getClient: (id) => load().clients[id],
    addClient(client) {
      const s = load();
      const ids = Object.keys(s.clients);
      if (ids.length >= MAX_CLIENTS) delete s.clients[ids.sort((x, y) => s.clients[x].createdAt - s.clients[y].createdAt)[0]];
      s.clients[client.client_id] = client;
      save(s);
    },
    /** Nieuw paar toegangstoken + refresh token; alleen de hashes worden bewaard. */
    issue(user, clientId) {
      const s = load();
      const access = random();
      const refresh = random();
      const t = now();
      s.access[hashToken(access)] = { user, clientId, expiresAt: t + ACCESS_TTL_MS };
      s.refresh[hashToken(refresh)] = { user, clientId, expiresAt: t + REFRESH_TTL_MS };
      save(s);
      return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh };
    },
    /** Refresh token inwisselen: het oude vervalt meteen (rotatie). */
    rotate(refresh, clientId) {
      const s = load();
      const key = hashToken(refresh);
      const entry = s.refresh[key];
      if (!entry || entry.expiresAt < now() || entry.clientId !== clientId) return null;
      delete s.refresh[key];
      save(s);
      return entry.user;
    },
    checkAccess(token) {
      const entry = load().access[hashToken(token)];
      return entry && entry.expiresAt >= now() ? entry : null;
    },
    /** Alles van één gebruiker intrekken, bv. als hij uit ALLOWED_USERS verdwijnt. */
    revokeUser(user) {
      const s = load();
      for (const kind of ["access", "refresh"]) for (const [k, v] of Object.entries(s[kind])) if (v.user === user) delete s[kind][k];
      save(s);
    },
  };
}

/** Haalt een Client ID Metadata Document op (client_id is dan een https-URL). */
async function fetchClientMetadata(clientId) {
  const u = new URL(clientId);
  if (u.protocol !== "https:" || !hostMatches(u.hostname, ALLOWED_CIMD_HOSTS)) throw new Error("client_id-host niet toegestaan");
  const res = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`metadata niet opgehaald (${res.status})`);
  const doc = await res.json();
  if (doc.client_id !== clientId) throw new Error("client_id in het document klopt niet");
  return { client_id: clientId, client_name: String(doc.client_name ?? u.hostname).slice(0, 100), redirect_uris: (doc.redirect_uris ?? []).filter(allowedRedirect) };
}

function connectorSettings(config) {
  const r = config.receipts;
  const publicUrl = (process.env.CONNECTOR_PUBLIC_URL || "").replace(/\/+$/, "");
  const s = { publicUrl, tenantId: r.tenantId, clientId: r.clientId, clientSecret: process.env.ENTRA_CLIENT_SECRET || "", allowedUsers: r.allowedUsers };
  const missing = [
    !publicUrl && "CONNECTOR_PUBLIC_URL",
    !s.tenantId && "ENTRA_TENANT_ID",
    !s.clientId && "ENTRA_CLIENT_ID",
    !s.clientSecret && "ENTRA_CLIENT_SECRET",
    !s.allowedUsers.length && "ALLOWED_USERS",
  ].filter(Boolean);
  return { ...s, missing };
}

const htmlEscape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * Registreert de OAuth-routes. Geeft { enabled, authenticate(req) } terug;
 * authenticate levert het e-mailadres van de gebruiker of null.
 */
function registerConnectorAuth(app, config, deps = {}) {
  const s = connectorSettings(config);
  if (s.missing.length) {
    console.log(`OAuth voor Claude staat uit; ontbreekt: ${s.missing.join(", ")}. X-API-Key werkt gewoon.`);
    return { enabled: false, authenticate: () => null, challenge: () => 'Bearer realm="mcp"' };
  }

  const store = deps.store ?? createStore(path.join(path.dirname(config.tokenStorePath), "connector-auth.json"));
  const entra = deps.entra ?? createEntraClient(s);
  const getMetadata = deps.fetchClientMetadata ?? fetchClientMetadata;
  const resource = `${s.publicUrl}/mcp`;
  const resourceMetadataUrl = `${s.publicUrl}/.well-known/oauth-protected-resource`;
  const callbackUrl = `${s.publicUrl}/connector/callback`;
  const logins = new Map(); // state naar Microsoft -> wat de client vroeg
  const codes = new Map(); // onze code -> { clientId, redirectUri, challenge, user }
  const expire = (map, key, ms) => setTimeout(() => map.delete(key), ms).unref();

  const resourceMeta = { resource, authorization_servers: [s.publicUrl], bearer_methods_supported: ["header"], resource_name: "Exact Online (Juvion)" };
  app.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) => res.json(resourceMeta));
  app.get(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"], (_req, res) =>
    res.json({
      issuer: s.publicUrl,
      authorization_endpoint: `${s.publicUrl}/authorize`,
      token_endpoint: `${s.publicUrl}/token`,
      registration_endpoint: `${s.publicUrl}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
    })
  );

  const oauthError = (res, status, error, description) => res.status(status).json({ error, error_description: description });

  app.post("/register", express.json({ limit: "16kb" }), (req, res) => {
    const uris = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris.map(String) : [];
    if (!uris.length || !uris.every(allowedRedirect)) {
      return oauthError(res, 400, "invalid_redirect_uri", "Alleen redirect-adressen van Claude of van localhost zijn toegestaan.");
    }
    const client = {
      client_id: `c_${random(16)}`,
      client_name: String(req.body.client_name ?? "MCP-client").slice(0, 100),
      redirect_uris: uris,
      createdAt: Date.now(),
    };
    store.addClient(client);
    res.status(201).json({
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: Math.floor(client.createdAt / 1000),
    });
  });

  async function resolveClient(clientId) {
    if (/^https:\/\//.test(clientId)) return getMetadata(clientId).catch(() => null);
    return store.getClient(clientId) ?? null;
  }

  app.get("/authorize", async (req, res) => {
    const q = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, typeof v === "string" ? v : ""]));
    const client = q.client_id ? await resolveClient(q.client_id) : null;
    // Zonder geldige client of redirect-adres sturen we nergens heen: alleen een foutpagina.
    if (!client || !client.redirect_uris.includes(q.redirect_uri) || !allowedRedirect(q.redirect_uri)) {
      return res.status(400).type("html").send("<h1>Onbekende client of redirect-adres</h1><p>Verbind de connector opnieuw vanuit Claude.</p>");
    }
    const back = (params) => {
      const u = new URL(q.redirect_uri);
      for (const [k, v] of Object.entries({ ...params, state: q.state })) if (v) u.searchParams.set(k, v);
      return res.redirect(u.toString());
    };
    if (q.response_type !== "code") return back({ error: "unsupported_response_type" });
    if (q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) {
      return back({ error: "invalid_request", error_description: "PKCE met S256 is verplicht." });
    }
    if (q.resource && q.resource.replace(/\/+$/, "") !== resource) return back({ error: "invalid_target" });

    const state = random();
    const verifier = random(48);
    const nonce = random();
    logins.set(state, { clientId: client.client_id, redirectUri: q.redirect_uri, clientState: q.state, challenge: q.code_challenge, verifier, nonce });
    expire(logins, state, LOGIN_TTL_MS);
    res.redirect(entra.authorizeUrl({ redirectUri: callbackUrl, state, nonce, challenge: b64url(sha256(verifier)) }));
  });

  app.get("/connector/callback", async (req, res) => {
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const login = logins.get(state);
    if (!login) return res.status(400).type("html").send("<h1>Inloggen verlopen</h1><p>Verbind de connector opnieuw vanuit Claude.</p>");
    logins.delete(state);
    const back = (params) => {
      const u = new URL(login.redirectUri);
      for (const [k, v] of Object.entries({ ...params, state: login.clientState })) if (v) u.searchParams.set(k, v);
      return res.redirect(u.toString());
    };
    if (req.query.error || typeof req.query.code !== "string") return back({ error: "access_denied" });
    let user;
    try {
      user = await entra.userFromCode({ code: req.query.code, redirectUri: callbackUrl, verifier: login.verifier, nonce: login.nonce });
    } catch (err) {
      console.error("connector-login:", err.message);
      return back({ error: "access_denied", error_description: "Inloggen bij Microsoft is mislukt." });
    }
    if (!s.allowedUsers.includes(user)) {
      return res.status(403).type("html").send(`<h1>Geen toegang</h1><p>${htmlEscape(user)} staat niet in de lijst met toegestane gebruikers.</p>`);
    }
    const code = random();
    codes.set(code, { clientId: login.clientId, redirectUri: login.redirectUri, challenge: login.challenge, user });
    expire(codes, code, CODE_TTL_MS);
    console.log(`connector-login: ${user} via ${login.clientId}`);
    back({ code });
  });

  app.post("/token", express.urlencoded({ extended: false, limit: "16kb" }), express.json({ limit: "16kb" }), (req, res) => {
    res.set("Cache-Control", "no-store");
    const b = req.body ?? {};
    if (b.grant_type === "authorization_code") {
      const entry = codes.get(String(b.code ?? ""));
      codes.delete(String(b.code ?? "")); // een code werkt hoogstens één keer
      if (!entry || entry.clientId !== b.client_id || entry.redirectUri !== b.redirect_uri) return oauthError(res, 400, "invalid_grant", "Code ongeldig of verlopen.");
      if (!verifyPkce(b.code_verifier, entry.challenge)) return oauthError(res, 400, "invalid_grant", "PKCE-controle mislukt.");
      if (!s.allowedUsers.includes(entry.user)) return oauthError(res, 400, "invalid_grant", "Gebruiker heeft geen toegang meer.");
      return res.json(store.issue(entry.user, entry.clientId));
    }
    if (b.grant_type === "refresh_token") {
      const user = store.rotate(String(b.refresh_token ?? ""), String(b.client_id ?? ""));
      if (!user) return oauthError(res, 400, "invalid_grant", "Refresh token ongeldig of verlopen.");
      if (!s.allowedUsers.includes(user)) {
        store.revokeUser(user);
        return oauthError(res, 400, "invalid_grant", "Gebruiker heeft geen toegang meer.");
      }
      return res.json(store.issue(user, String(b.client_id)));
    }
    oauthError(res, 400, "unsupported_grant_type", "Alleen authorization_code en refresh_token.");
  });

  return {
    enabled: true,
    authenticate(req) {
      const auth = req.header("authorization") || "";
      if (!auth.startsWith("Bearer ")) return null;
      const entry = store.checkAccess(auth.slice(7));
      return entry && s.allowedUsers.includes(entry.user) ? entry.user : null;
    },
    challenge: () => `Bearer resource_metadata="${resourceMetadataUrl}"`,
  };
}

/** Inloggen bij Microsoft (Entra) met de bestaande app-registratie: code + PKCE + client secret, daarna het ID-token controleren. */
function createEntraClient(s) {
  const { jwtVerify, createRemoteJWKSet } = require("jose");
  const base = `https://login.microsoftonline.com/${s.tenantId}`;
  const keys = createRemoteJWKSet(new URL(`${base}/discovery/v2.0/keys`));
  return {
    authorizeUrl({ redirectUri, state, nonce, challenge }) {
      const u = new URL(`${base}/oauth2/v2.0/authorize`);
      u.search = new URLSearchParams({
        client_id: s.clientId,
        response_type: "code",
        response_mode: "query",
        redirect_uri: redirectUri,
        scope: "openid profile email",
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
        prompt: "select_account",
      }).toString();
      return u.toString();
    },
    async userFromCode({ code, redirectUri, verifier, nonce }) {
      const res = await fetch(`${base}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: s.clientId,
          client_secret: s.clientSecret,
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          scope: "openid profile email",
        }),
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.id_token) throw new Error(`Entra token: ${data.error_description ?? data.error ?? res.status}`);
      const { payload } = await jwtVerify(data.id_token, keys, { issuer: `${base}/v2.0`, audience: s.clientId, algorithms: ["RS256"] });
      if (payload.nonce !== nonce) throw new Error("nonce klopt niet");
      return String(payload.preferred_username || payload.email || "").toLowerCase();
    },
  };
}

module.exports = { registerConnectorAuth, createStore, allowedRedirect, verifyPkce };
