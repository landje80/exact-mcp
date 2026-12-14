// Draaien: npm test (in Plesk: "Script uitvoeren" -> test). Geen Exact-verbinding nodig.
"use strict";
const assert = require("node:assert/strict");
const { analyzeHistory, autoEligibility, signature, vatAmount } = require("../dist/booking.js");

// Exact levert 21% als 0.21 (regressie: eerst werd er nog door 100 gedeeld).
assert.equal(vatAmount(1.56, 0.21), 0.33);
assert.equal(vatAmount(100, 0.09), 9);
assert.equal(vatAmount(50, 0), 0);

const entry = (id, journal = "70 ") => ({ EntryID: id, Journal: journal });
const line = (id, amount, gl = "gl-energie", vat = "1  ") => ({ EntryID: id, GLAccount: gl, GLAccountCode: "4210", GLAccountDescription: "Energie", VATCode: vat, AmountFC: amount });

// Vier vergelijkbare energiefacturen (nieuwste eerst)
const entries = ["a", "b", "c", "d"].map((id) => entry(id));
const lines = [line("a", 100), line("b", 110), line("c", 95), line("d", 105)];
const a = analyzeHistory(entries, lines);
assert.equal(a.count, 4);
assert.equal(a.journal, "70");
assert.equal(a.sigShare, 1);
assert.equal(a.net.last, 100);
assert.equal(a.net.median, 105);

const same = { journal: "70", sig: signature([{ gl: "gl-energie", vat: "1" }]), net: 102 };
assert.deepEqual(autoEligibility(a, same), { eligible: true, reasons: [] });

// Elk afwijkend kenmerk blokkeert automatisch boeken
assert.equal(autoEligibility(a, { ...same, journal: "71" }).eligible, false);
assert.equal(autoEligibility(a, { ...same, sig: signature([{ gl: "andere", vat: "1" }]) }).eligible, false);
assert.equal(autoEligibility(a, { ...same, net: 400 }).eligible, false); // te hoog t.o.v. mediaan
assert.equal(autoEligibility(a, same, true).eligible, false); // onvolledige historie

// Te weinig historie, of een nieuwe leverancier, mag nooit automatisch
const few = analyzeHistory(entries.slice(0, 2), lines.slice(0, 2));
assert.equal(autoEligibility(few, same).eligible, false);
assert.equal(autoEligibility(analyzeHistory([], []), same).eligible, false);

// PDF-opslag: alleen echte PDF's, en een uploadId kan niet naar buiten de map wijzen
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { saveUpload, readUpload } = require("../dist/uploads.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-test-"));
const cfg = { tokenStorePath: path.join(tmp, "tokens.json") };
const saved = saveUpload(cfg, Buffer.from("%PDF-1.4 test"), "../../factuur 1.pdf");
assert.equal(saved.fileName, "factuur 1.pdf");
assert.equal(readUpload(cfg, saved.uploadId).content.toString(), "%PDF-1.4 test");
assert.throws(() => saveUpload(cfg, Buffer.from("<html>"), "x.pdf"), /geen PDF- of afbeeldingsbestand/);
assert.throws(() => readUpload(cfg, "../tokens"), /Ongeldig/);
assert.throws(() => readUpload(cfg, "0000000000000000"), /niet gevonden/);
fs.rmSync(tmp, { recursive: true, force: true });

// Bonnetjes-voorstel: factuurnummer, crediteur zoeken, historie overnemen
const { fallbackInvoiceNumber, supplierSearchTerm, applyHistory } = require("../dist/receipts.js");
assert.equal(fallbackInvoiceNumber("2026-12-09", 1.89), "BON-20261209-189");
assert.equal(supplierSearchTerm("De Restaurant Smaak B.V."), "Smaak");
assert.equal(supplierSearchTerm(""), "");
const vats = [{ code: "2", pct: 21 }, { code: "9", pct: 21 }, { code: "09", pct: 9 }];
const usual = { count: 3, usualLines: [{ glAccountId: "gl-usual", vatCode: "2" }] };
const [same21, low] = applyHistory([{ glAccountId: "x", vatCode: "9" }, { glAccountId: "y", vatCode: "09" }], usual, vats);
assert.equal(same21.glAccountId, "gl-usual");
assert.equal(same21.vatCode, "2");
assert.equal(low.vatCode, "09"); // ander tarief: btw-code van de bon houden
assert.deepEqual(applyHistory([{ glAccountId: "x" }], { count: 0, usualLines: [] }, vats), [{ glAccountId: "x" }]);
assert.ok(require("jose").jwtVerify, "jose is geinstalleerd");

// Exact antwoordt met d.results, of met een kale array als $top is meegegeven
const { rows } = require("../dist/booking.js");
assert.deepEqual(rows({ d: { results: [1] } }), [1]);
assert.deepEqual(rows({ d: [2] }), [2]);
assert.deepEqual(rows({ d: {} }), []);
assert.deepEqual(rows(undefined), []);

// Crediteur alleen voorselecteren bij precies een treffer
const { matchSupplier } = require("../dist/receipts.js");
const creditors = [{ id: "p", name: "Johan Land (privé)" }, { id: "s", name: "Shell Zwolle" }, { id: "t", name: "Shell Kampen" }, { id: "a", name: "Anthropic Ireland" }];
assert.equal(matchSupplier(creditors, true, "Anthropic Ireland, Limited"), "p");
assert.equal(matchSupplier(creditors, false, "Anthropic Ireland, Limited"), "a");
assert.equal(matchSupplier(creditors, false, "Shell"), "");
assert.equal(matchSupplier(creditors, false, ""), "");

console.log("booking tests: ok");
