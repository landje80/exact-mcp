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

// Boeken met extra bijlagen tegen een nagemaakte Exact-client
(async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createBooking } = require("../dist/booking.js");
  const { saveUpload } = require("../dist/uploads.js");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "booking-test-"));
  const config = { tokenStorePath: path.join(dir, "tokens.json"), allowWrite: true };
  const SUPPLIER = "11111111-1111-1111-1111-111111111111";
  const GL = "22222222-2222-2222-2222-222222222222";
  const pdf = (text) => Buffer.from("%PDF-1.4 " + text);

  let failNextAttachment = null;
  const posts = [];
  const client = {
    async request(method, resource, { body } = {}) {
      if (method === "POST") {
        if (resource === "documents/DocumentAttachments" && failNextAttachment === body.FileName) {
          failNextAttachment = null;
          throw new Error("Exact is even stuk");
        }
        posts.push({ resource, body });
        if (resource === "documents/Documents") return { d: { ID: "doc-1" } };
        if (resource === "purchaseentry/PurchaseEntries") return { d: { EntryID: "e1", EntryNumber: 60001 } };
        return { d: {} };
      }
      const data = {
        "crm/Accounts": [{ ID: SUPPLIER, Name: "Leverancier", IsSupplier: true }],
        "financial/Journals": [{ Code: "60", Description: "Inkoop", IsBlocked: false }],
        "financial/GLAccounts": [{ ID: GL, Code: "4000", Description: "Kosten", BalanceType: "W" }],
        "vat/VATCodes": [{ Code: "2", Percentage: 0.21, Type: "E", IsBlocked: false, Charged: false }],
      }[resource];
      return { d: { results: data ?? [] } };
    },
  };

  const booking = createBooking(config, client);
  const main = saveUpload(config, pdf("hoofd"), "factuur.pdf").uploadId;
  const extra = saveUpload(config, pdf("extra"), "bijlage.pdf").uploadId;
  const input = {
    division: "1", supplierId: SUPPLIER, journal: "60", invoiceDate: "2026-12-01", invoiceNumber: "F1", totalInclVat: 121,
    uploadId: main, extraUploadIds: [extra, extra, main], lines: [{ glAccountId: GL, amountExclVat: 100, vatCode: "2" }],
  };

  // Dubbele en dezelfde-als-hoofdbestand-ids tellen niet mee
  const preview = await booking.prepare(input);
  assert.deepEqual(preview.attachments, ["factuur.pdf", "bijlage.pdf"]);

  // Mislukt de tweede bijlage, dan blijft het document en de eerste bijlage staan en wordt niets dubbel gepost
  failNextAttachment = "bijlage.pdf";
  await assert.rejects(booking.commit({ draftId: preview.draftId, division: "1" }), /even stuk/);
  assert.equal(posts.filter((p) => p.resource === "purchaseentry/PurchaseEntries").length, 0);
  const result = await booking.commit({ draftId: preview.draftId, division: "1" });
  assert.equal(result.booked, true);
  assert.equal(posts.filter((p) => p.resource === "documents/Documents").length, 1);
  assert.deepEqual(posts.filter((p) => p.resource === "documents/DocumentAttachments").map((p) => p.body.FileName), ["factuur.pdf", "bijlage.pdf"]);
  assert.equal(posts.find((p) => p.resource === "purchaseentry/PurchaseEntries").body.Document, "doc-1");

  fs.rmSync(dir, { recursive: true, force: true });
  console.log("booking tests: ok");
})();
