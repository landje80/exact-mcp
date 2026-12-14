// Handmatig gecompileerd (CommonJS) uit src/config.ts.
"use strict";

require("dotenv/config");
const path = require("node:path");

const COUNTRY_HOSTS = {
  nl: "https://start.exactonline.nl",
  be: "https://start.exactonline.be",
  de: "https://start.exactonline.de",
  fr: "https://start.exactonline.fr",
  uk: "https://start.exactonline.co.uk",
  es: "https://start.exactonline.es",
  us: "https://start.exactonline.com",
};

function required(name, value) {
  if (!value) {
    throw new Error(
      `Ontbrekende environment variable: ${name}. Kopieer .env.example naar .env en vul in.`
    );
  }
  return value;
}

function loadConfig() {
  const country = (process.env.EXACT_COUNTRY || "nl").toLowerCase();
  const baseUrl = COUNTRY_HOSTS[country];
  if (!baseUrl) {
    throw new Error(
      `Onbekende EXACT_COUNTRY "${country}". Ondersteund: ${Object.keys(COUNTRY_HOSTS).join(", ")}`
    );
  }

  return {
    clientId: required("EXACT_CLIENT_ID", process.env.EXACT_CLIENT_ID),
    clientSecret: required("EXACT_CLIENT_SECRET", process.env.EXACT_CLIENT_SECRET),
    redirectUri: process.env.EXACT_REDIRECT_URI || "http://localhost:8934/callback",
    country,
    baseUrl,
    division: process.env.EXACT_DIVISION || undefined,
    allowWrite: (process.env.ALLOW_WRITE || "false").toLowerCase() === "true",
    // Ongecontroleerde schrijftools (exact_post/put/delete, create_*): standaard uit.
    allowGenericWrite: (process.env.ALLOW_GENERIC_WRITE || "false").toLowerCase() === "true",
    tokenStorePath: path.resolve(process.env.TOKEN_STORE_PATH || "./tokens.json"),
    mcpApiKey: process.env.MCP_API_KEY || undefined,
    adminSetupKey: process.env.ADMIN_SETUP_KEY || undefined,
    // Bonnetjes-app (receipts.js). Ontbreekt iets, dan staan die routes uit.
    receipts: {
      appOrigin: process.env.APP_ORIGIN || "",
      tenantId: process.env.ENTRA_TENANT_ID || "",
      clientId: process.env.ENTRA_CLIENT_ID || "",
      allowedUsers: (process.env.ALLOWED_USERS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean),
      anthropicApiKey: process.env.ANTHROPIC_API_KEY || "",
      model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
    },
  };
}

module.exports = { loadConfig };
