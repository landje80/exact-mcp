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

// Bedrijf herkennen aan de koper op de factuur
const { normalizeName, matchDivision, choosePaidVia, bumpHabit } = require("../dist/receipts.js");
assert.equal(normalizeName("J.E. Land Holding B.V."), "jelandholding");
assert.equal(normalizeName("Nice Lunch BV"), normalizeName("NiceLunch"));
const divisions = [
  { code: "1", name: "GBL B.V.", vat: "NL815478069B01", kvk: "05073392" },
  { code: "2", name: "J.E. Land Holding B.V.", vat: "NL000000000B01", kvk: "05080427" },
  { code: "3", name: "NiceLunch", vat: "", kvk: "" },
];
assert.equal(matchDivision(divisions, { vat: "NL 8154.78069 B01" })?.code, "1"); // btw-nummer, ook met spaties en punten
assert.equal(matchDivision(divisions, { kvk: "05080427" })?.code, "2");
assert.equal(matchDivision(divisions, { name: "J.E. Land Holding" })?.code, "2");
assert.equal(matchDivision(divisions, { name: "Nice Lunch B.V., Zwolle" })?.code, "3"); // naam bevat de bedrijfsnaam
assert.equal(matchDivision(divisions, { name: "Jansen Bouw" }), null);
assert.equal(matchDivision(divisions, { name: "", vat: "", kvk: "" }), null); // kassabon zonder koper
assert.equal(matchDivision([...divisions, { code: "4", name: "GBL Beheer", vat: "", kvk: "" }], { name: "GBL" })?.code, "1"); // gelijke naam wint van "bevat"
assert.equal(matchDivision([{ code: "5", name: "Land", vat: "", kvk: "" }, { code: "6", name: "Land BV", vat: "", kvk: "" }], { name: "Land" }), null); // twee gelijke namen: niet raden

// Betaalwijze: het document bepaalt het soort, de gewoonte de rekening, anders een logische gok
const habit = { counts: { "Eigen rekening": 3, "Zakelijke creditcard": 1 }, last: "Zakelijke creditcard" };
assert.equal(choosePaidVia({ habit, receipt: { paymentCue: "kaart" } }).value, "Eigen rekening"); // gewoonte binnen "kaart"
assert.equal(choosePaidVia({ habit, receipt: { paymentCue: "contant" } }).value, "Contant"); // contant gaat voor de gewoonte
assert.equal(choosePaidVia({ habit, receipt: { paymentCue: "bank" } }).value, "Eigen rekening");
assert.equal(choosePaidVia({ habit: { counts: { "Zakelijke creditcard": 2 } }, receipt: { paymentCue: "bank" } }).value, "Zakelijke rekening"); // gewoonte past niet bij bank
assert.equal(choosePaidVia({ habit, receipt: { paymentCue: "onbekend" } }).value, "Eigen rekening");
assert.equal(choosePaidVia({ habit: { counts: { a: 1, b: 1 } }, receipt: { paymentCue: "onbekend" } }).value, "Zakelijke rekening"); // onbekende waarden negeren
assert.equal(choosePaidVia({ receipt: { paymentCue: "kaart" } }).value, "Zakelijke creditcard");
assert.equal(choosePaidVia({ receipt: { paymentCue: "onbekend", documentKind: "factuur" } }).value, "Zakelijke rekening");
assert.equal(choosePaidVia({ receipt: { paymentCue: "onbekend", documentKind: "kassabon" } }).value, "Eigen rekening");
const tie = { counts: { "Eigen rekening": 1, "Zakelijke creditcard": 1 }, last: "Zakelijke creditcard" };
assert.equal(choosePaidVia({ habit: tie, receipt: { paymentCue: "kaart" } }).value, "Zakelijke creditcard"); // gelijkspel: laatste keuze
assert.deepEqual(bumpHabit(undefined, "Contant"), { counts: { Contant: 1 }, last: "Contant" });
assert.deepEqual(bumpHabit({ counts: { Contant: 1 }, last: "Contant" }, "Eigen rekening"), { counts: { Contant: 1, "Eigen rekening": 1 }, last: "Eigen rekening" });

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

  // Nieuwe crediteur: eerst de relatie, dan document en bijlage, als laatste de boeking
  const NB_ID = "55555555-5555-5555-5555-555555555555";
  const nbAccounts = [];
  let nbOrder = [];
  let nbExactMarksSupplier = true;
  let nbRejectAddress = false;
  let nbRejectBank = false;
  const nbBodies = [];
  const nbClient = {
    async request(method, resource, { body, query } = {}) {
      if (method === "POST") {
        nbOrder.push(resource);
        nbBodies.push({ resource, body });
        if (resource === "crm/Accounts" && nbRejectAddress && body.AddressLine1) throw new Error("Exact Online API-fout POST crm/Accounts (400): Postcode te lang");
        if (resource === "crm/BankAccounts" && nbRejectBank) throw new Error("Exact Online API-fout POST crm/BankAccounts (400): ongeldig");
        if (resource === "crm/Accounts") {
          nbAccounts.push({ ID: NB_ID, Name: body.Name, IsSupplier: nbExactMarksSupplier && body.IsSupplier });
          return { d: { ID: NB_ID } };
        }
        if (resource === "documents/Documents") { assert.equal(body.Account, NB_ID); return { d: { ID: "doc-nb" } }; }
        if (resource === "purchaseentry/PurchaseEntries") { assert.equal(body.Supplier, NB_ID); assert.equal(body.Document, "doc-nb"); return { d: { EntryID: "e", EntryNumber: 7 } }; }
        return { d: {} };
      }
      if (method === "PUT") { nbOrder.push("PUT " + resource); return null; }
      if (resource === "crm/Accounts") {
        const byId = String(query?.$filter).startsWith("ID eq");
        return { d: { results: byId ? nbAccounts.filter((a) => query.$filter.includes(a.ID)) : nbAccounts } };
      }
      const data = {
        "financial/Journals": [{ Code: "60", Description: "Inkoop", IsBlocked: false }],
        "financial/GLAccounts": [{ ID: GL, Code: "4000", Description: "Kosten", BalanceType: "W" }],
        "vat/VATCodes": [{ Code: "2", Percentage: 0.21, Type: "E", IsBlocked: false, Charged: false }],
        "cashflow/PaymentConditions": [{ Code: "14", Description: "14 dagen", PaymentDays: 14, PaymentEndOfMonths: 0 }, { Code: "30", Description: "30 dagen", PaymentDays: 30, PaymentEndOfMonths: 0 }],
      }[resource];
      return { d: { results: data ?? [] } };
    },
  };
  const nbBooking = createBooking(config, nbClient);
  const nbInput = (name, invoiceNumber) => ({
    division: "1", newSupplierName: name, journal: "60", invoiceDate: "2026-12-02", invoiceNumber, totalInclVat: 121,
    uploadId: saveUpload(config, pdf(invoiceNumber), invoiceNumber + ".pdf").uploadId,
    lines: [{ glAccountId: GL, amountExclVat: 100, vatCode: "2" }],
  });

  const nbPreview = await nbBooking.prepare(nbInput("Nieuwe Leverancier B.V.", "N1"));
  assert.equal(nbPreview.newSupplier, true);
  assert.match(nbPreview.warnings.join(" "), /Nieuwe crediteur/);
  assert.deepEqual(nbOrder, []); // voorbereiden schrijft niets naar Exact
  const nbDone = await nbBooking.commit({ draftId: nbPreview.draftId, division: "1" });
  assert.deepEqual(nbOrder, ["crm/Accounts", "documents/Documents", "documents/DocumentAttachments", "purchaseentry/PurchaseEntries"]);
  assert.equal(nbDone.supplierCreated, true);

  // Tweede boeking met dezelfde naam (rechtsvorm telt niet): de bestaande crediteur wordt gebruikt, niet nog een aangemaakt
  nbOrder = [];
  const nbAgain = await nbBooking.commit({ draftId: (await nbBooking.prepare(nbInput("Nieuwe Leverancier", "N2"))).draftId, division: "1" });
  assert.equal(nbOrder.includes("crm/Accounts"), false);
  assert.deepEqual([nbAgain.supplierCreated, nbAgain.supplierReused], [false, true]);

  // Adres en bankrekening gaan mee: relatie met adres, dan de bankrekening, dan document en boeking
  const details = { addressLine1: "Marsweg 40", postcode: "8013 PD", city: "Zwolle", country: "nl", iban: "nl91 abna 0417 1643 00" };
  nbOrder = [];
  nbBodies.length = 0;
  const nbFull = await nbBooking.commit({ draftId: (await nbBooking.prepare({ ...nbInput("Compleet BV", "N7"), newSupplierDetails: details })).draftId, division: "1" });
  assert.deepEqual(nbOrder, ["crm/Accounts", "crm/BankAccounts", "documents/Documents", "documents/DocumentAttachments", "purchaseentry/PurchaseEntries"]);
  assert.deepEqual(nbBodies[0].body, { Name: "Compleet BV", IsSupplier: true, AddressLine1: "Marsweg 40", Postcode: "8013 PD", City: "Zwolle", Country: "NL" });
  assert.deepEqual(nbBodies[1].body, { Account: NB_ID, BankAccount: "NL91ABNA0417164300", Main: true }); // IBAN zonder spaties, hoofdletters
  assert.deepEqual(nbFull.supplierNotes, []);

  // Een ongeldig IBAN stopt het boeken voordat er iets is aangemaakt
  nbOrder = [];
  await assert.rejects(nbBooking.prepare({ ...nbInput("Fout IBAN BV", "N8"), newSupplierDetails: { iban: "NL91ABNA0417164301" } }), /IBAN/);
  assert.deepEqual(nbOrder, []);

  // Weigert Exact het adres: de crediteur komt er zonder adres, de boeking gaat door met een melding
  nbRejectAddress = true;
  nbBodies.length = 0;
  const nbNoAddress = await nbBooking.commit({ draftId: (await nbBooking.prepare({ ...nbInput("Zonder Adres BV", "N9"), newSupplierDetails: details })).draftId, division: "1" });
  const nbPosted = nbBodies.filter((b) => b.resource === "crm/Accounts");
  assert.equal(nbPosted.length, 2);
  assert.equal(nbPosted[1].body.AddressLine1, undefined);
  assert.match(nbNoAddress.supplierNotes.join(" "), /Adres niet overgenomen/);
  assert.equal(nbNoAddress.booked, true);
  nbRejectAddress = false;

  // Weigert Exact de bankrekening: de boeking gaat door met een melding
  nbRejectBank = true;
  const nbNoBank = await nbBooking.commit({ draftId: (await nbBooking.prepare({ ...nbInput("Zonder Bank BV", "N10"), newSupplierDetails: details })).draftId, division: "1" });
  assert.match(nbNoBank.supplierNotes.join(" "), /IBAN niet toegevoegd/);
  assert.equal(nbNoBank.booked, true);
  nbRejectBank = false;

  // Bestaande crediteur: adres en IBAN worden niet overschreven
  nbOrder = [];
  const nbExisting = await nbBooking.commit({ draftId: (await nbBooking.prepare({ ...nbInput("Compleet", "N11"), newSupplierDetails: details })).draftId, division: "1" });
  assert.equal(nbOrder.includes("crm/Accounts") || nbOrder.includes("crm/BankAccounts"), false);
  assert.match(nbExisting.supplierNotes.join(" "), /niet gewijzigd/);

  // Betalingsconditie: zonder vervaldatum volgt die uit de conditie; een eigen vervaldatum gaat voor
  const entryBody = () => nbBodies.filter((b) => b.resource === "purchaseentry/PurchaseEntries").pop().body;
  const nbTerm = await nbBooking.prepare({ ...nbInput("Termijn BV", "N12"), paymentCondition: "30" });
  assert.equal(nbTerm.dueDate, "2027-01-01"); // 2 december + 30 dagen
  assert.match(nbTerm.paymentCondition, /30 dagen/);
  await nbBooking.commit({ draftId: nbTerm.draftId, division: "1" });
  assert.equal(entryBody().PaymentCondition, "30");
  assert.equal(entryBody().DueDate, "2027-01-01T00:00:00");
  const nbOwnDue = await nbBooking.prepare({ ...nbInput("Termijn BV", "N13"), paymentCondition: "30", dueDate: "2026-12-20" });
  await nbBooking.commit({ draftId: nbOwnDue.draftId, division: "1" });
  assert.equal(entryBody().DueDate, "2026-12-20T00:00:00");
  await assert.rejects(nbBooking.prepare({ ...nbInput("Termijn BV", "N14"), paymentCondition: "99" }), /Betalingsconditie '99' bestaat niet/);
  await nbBooking.prepare(nbInput("Termijn BV", "N15")).then(async (p) => { await nbBooking.commit({ draftId: p.draftId, division: "1" }); });
  assert.equal(entryBody().PaymentCondition, undefined); // zonder keuze niets meesturen

  // Creditnota: negatieve bedragen gaan door, met spiegelbeeldige btw, een melding en nooit automatisch
  const nbCredit = await nbBooking.prepare({ ...nbInput("Termijn BV", "C1"), totalInclVat: -121, lines: [{ glAccountId: GL, amountExclVat: -100, vatCode: "2" }] });
  assert.deepEqual(nbCredit.totals, { net: -100, vat: -21, gross: -121 });
  assert.match(nbCredit.warnings.join(" "), /creditnota/);
  assert.equal(nbCredit.autoEligible, false);
  assert.match(nbCredit.autoBlockedBecause.join(" "), /creditnota/);
  await nbBooking.commit({ draftId: nbCredit.draftId, division: "1" });
  assert.equal(entryBody().PurchaseEntryLines[0].AmountFC, -100);
  // Een korting op een gewone factuur: één negatieve regel, het totaal blijft positief
  const nbDiscount = await nbBooking.prepare({ ...nbInput("Termijn BV", "C2"), totalInclVat: 60.5, lines: [{ glAccountId: GL, amountExclVat: 100, vatCode: "2" }, { glAccountId: GL, amountExclVat: -50, vatCode: "2" }] });
  assert.deepEqual(nbDiscount.totals, { net: 50, vat: 10.5, gross: 60.5 });
  assert.doesNotMatch(nbDiscount.warnings.join(" "), /creditnota/);
  // Een totaal van 0 is geen boeking
  await assert.rejects(nbBooking.prepare({ ...nbInput("Termijn BV", "C3"), lines: [{ glAccountId: GL, amountExclVat: 100, vatCode: "2" }, { glAccountId: GL, amountExclVat: -100, vatCode: "2" }] }), /totaal van de boeking is 0/);
  const { vatAmount } = require("../dist/booking.js");
  assert.equal(vatAmount(-100, 0.21), -21);
  assert.equal(vatAmount(-3.33, 0.21), -vatAmount(3.33, 0.21)); // afronden is symmetrisch
  assert.equal(require("../dist/receipts.js").fallbackInvoiceNumber("2026-12-01", -12.1), "CREDIT-20261201-1210");

  // Voorbereiding faalt (onbekende btw-code): er wordt niets aangemaakt
  nbOrder = [];
  await assert.rejects(nbBooking.prepare({ ...nbInput("Andere Leverancier", "N3"), lines: [{ glAccountId: GL, amountExclVat: 100, vatCode: "99" }] }), /BTW-code/);
  assert.deepEqual(nbOrder, []);
  await assert.rejects(nbBooking.prepare({ ...nbInput("X Y", "N4"), supplierId: SUPPLIER }), /óf een nieuwe/);

  // Exact kent de nieuwe relatie niet als crediteur: niets boeken, en een nieuwe poging legt uit waarom
  nbExactMarksSupplier = false;
  nbAccounts.length = 0;
  nbOrder = [];
  const nbBad = await nbBooking.prepare(nbInput("Vreemde Leverancier", "N5"));
  await assert.rejects(nbBooking.commit({ draftId: nbBad.draftId, division: "1" }), /niet als crediteur/);
  assert.equal(nbOrder.includes("documents/Documents"), false);
  assert.equal(nbOrder.includes("purchaseentry/PurchaseEntries"), false);
  assert.equal(nbOrder.some((o) => o.startsWith("PUT")), true); // eerst nog geprobeerd te corrigeren
  await assert.rejects(nbBooking.commit({ draftId: (await nbBooking.prepare(nbInput("Vreemde Leverancier", "N6"))).draftId, division: "1" }), /bestaat al een relatie/);

  // IBAN-controle en gegevens van de verkoper uit de factuur
  const { validIban } = require("../dist/booking.js");
  const { vendorDetails, paymentTerm, matchPaymentCondition, choosePaymentCondition } = require("../dist/receipts.js");
  const { dueDateFor } = require("../dist/booking.js");
  assert.equal(dueDateFor("2026-12-02", 30), "2027-01-01");
  assert.equal(dueDateFor("2026-01-17", 15, 2), "2026-04-15"); // voorbeeld uit de Exact-documentatie
  assert.equal(dueDateFor("2026-12-31", 0), "2026-12-31");
  const cond = (code, days, extra = {}) => ({ code, description: `${days} dagen ${code}`, days, endOfMonths: 0, discountPercent: 0, discountDays: 0, method: "B", ...extra });
  const t = (days, extra = {}) => ({ text: `${days} dagen`, days, endOfMonth: false, discountPercent: 0, discountDays: 0, collection: false, ...extra });
  const list = [cond("14", 14), cond("30", 30), cond("30I", 30, { method: "I" }), cond("30E", 30, { endOfMonths: 1 }), cond("8K", 30, { discountPercent: 0.02, discountDays: 8 })];
  assert.deepEqual(matchPaymentCondition(list, t(14)).map((c) => c.code), ["14"]);
  assert.deepEqual(matchPaymentCondition(list, t(30)).map((c) => c.code), ["30"]); // gewoon boven incasso
  assert.deepEqual(matchPaymentCondition(list, t(30, { collection: true })).map((c) => c.code), ["30I"]);
  assert.deepEqual(matchPaymentCondition(list, t(30, { endOfMonth: true })).map((c) => c.code), ["30E"]);
  assert.deepEqual(matchPaymentCondition(list, t(30, { discountPercent: 2, discountDays: 8 })).map((c) => c.code), ["8K"]); // 0,02 en 2 zijn allebei 2%
  assert.deepEqual(matchPaymentCondition(list, t(45)), []);
  assert.deepEqual(matchPaymentCondition(list, null), []);
  assert.equal(choosePaymentCondition(list, t(14), "30").code, "14"); // de factuur gaat voor de standaard
  assert.match(choosePaymentCondition(list, t(14), "30").reason, /14 dagen/);
  assert.equal(choosePaymentCondition(list, t(45), "30").code, ""); // genoemde termijn zonder passende conditie: gebruiker kiest
  assert.match(choosePaymentCondition(list, t(45), "30").reason, /geen betalingsconditie/);
  assert.equal(choosePaymentCondition(list, null, "30").code, "30"); // geen termijn op de factuur: standaard van de crediteur
  assert.equal(choosePaymentCondition(list, null, "").code, "");
  const twin = [cond("14", 14), cond("14B", 14)];
  assert.equal(choosePaymentCondition(twin, t(14), "").code, ""); // twee gelijke: niet voor de gebruiker kiezen
  assert.match(choosePaymentCondition(twin, t(14), "").reason, /meerdere/);
  assert.equal(choosePaymentCondition(twin, t(14), "14B").code, "14B"); // tenzij de standaard van de crediteur er één van is
  assert.equal(paymentTerm({ paymentTermDays: 14, paymentTermText: "binnen 14 dagen" }, "", "").days, 14);
  assert.equal(paymentTerm({ paymentTermDays: 0 }, "2026-12-01", "2026-12-31").days, 0); // direct betalen is een termijn
  assert.deepEqual([paymentTerm({ paymentTermDays: -1 }, "2026-12-01", "2026-12-31").days, paymentTerm({ paymentTermDays: -1 }, "2026-12-01", "2026-12-31").text], [30, "vervaldatum 2026-12-31"]);
  assert.equal(paymentTerm({ paymentTermDays: -1 }, "2026-12-01", ""), null);
  assert.equal(paymentTerm({ paymentTermDays: -1 }, "2026-12-01", "2025-01-01"), null); // vervaldatum voor factuurdatum: niet bruikbaar
  assert.equal(validIban("NL91ABNA0417164300"), true);
  assert.equal(validIban("nl91 abna 0417 1643 00"), true);
  assert.equal(validIban("GB82 WEST 1234 5698 7654 32"), true);
  assert.equal(validIban("NL91ABNA0417164301"), false); // controlegetal klopt niet
  assert.equal(validIban("1234"), false);
  assert.equal(validIban(""), false);
  assert.equal(validIban(undefined), false);
  assert.deepEqual(
    vendorDetails({ vendorAddress: " Marsweg 40 ", vendorPostcode: "8013 PD", vendorCity: "Zwolle", vendorCountry: "nl", vendorIban: "NL91 ABNA 0417 1643 00" }),
    { addressLine1: "Marsweg 40", postcode: "8013 PD", city: "Zwolle", country: "NL", iban: "NL91ABNA0417164300" }
  );
  assert.deepEqual(vendorDetails({ vendorCountry: "Nederland", vendorIban: "NL91ABNA0417164301" }), { addressLine1: "", postcode: "", city: "", country: "", iban: "" }); // geen landcode, ongeldig IBAN
  assert.deepEqual(vendorDetails({}), { addressLine1: "", postcode: "", city: "", country: "", iban: "" });

  // Alleen een leverancier zonder enige treffer wordt als nieuw voorgesteld
  const { looksNew } = require("../dist/receipts.js");
  assert.equal(looksNew(creditors, false, "Totaal Onbekend BV"), true);
  assert.equal(looksNew(creditors, false, "Shell"), false); // twee treffers: onduidelijk, niet raden
  assert.equal(looksNew(creditors, false, "Anthropic Ireland, Limited"), false);
  assert.equal(looksNew(creditors, true, "Totaal Onbekend BV"), false); // privé betaald
  assert.equal(looksNew(creditors, false, ""), false);

  // /api/receipts met bedrijf en betaalwijze op automatisch, tegen nagemaakte Exact en Claude
  const express = require("express");
  const { registerReceiptRoutes } = require("../dist/receipts.js");
  require.cache[require.resolve("jose")] = {
    id: "jose", filename: "jose", loaded: true,
    exports: { jwtVerify: async () => ({ payload: { preferred_username: "johan@juvion.nl" } }), createRemoteJWKSet: () => null },
  };
  const PRIVATE_ID = "33333333-3333-3333-3333-333333333333";
  const VENDOR_ID = "44444444-4444-4444-4444-444444444444";
  const readClient = {
    getDivision: async () => "1",
    async request(method, resource, { query } = {}) {
      const filter = String(query?.$filter ?? "");
      if (resource === "crm/BankAccounts") return { d: filter.includes(PRIVATE_ID) ? [{ ID: "b1" }] : [] }; // alleen de privécrediteur heeft een bankrekening
      if (resource === "crm/Accounts" && filter.startsWith("ID eq")) {
        const all = [{ ID: PRIVATE_ID, Name: "Johan Land (privé)" }, { ID: VENDOR_ID, Name: "Anthropic Ireland", PaymentConditionPurchase: "30" }];
        return { d: all.filter((a) => filter.includes(a.ID)) };
      }
      const data = {
        "cashflow/PaymentConditions": [{ Code: "14", Description: "14 dagen", PaymentDays: 14, PaymentEndOfMonths: 0 }, { Code: "30", Description: "30 dagen", PaymentDays: 30, PaymentEndOfMonths: 0 }],
        "system/Divisions": [
          { Code: 1, Description: "GBL B.V.", VATNumber: "NL815478069B01", ChamberOfCommerceNumber: "05073392" },
          { Code: 2, Description: "Holding B.V.", VATNumber: "NL000000000B01", ChamberOfCommerceNumber: "05080427" },
        ],
        "bulk/Financial/GLAccounts": [{ ID: GL, Code: "4000", Description: "Kosten", BalanceType: "W" }],
        "vat/VATCodes": [{ Code: "2", Description: "Hoog", Percentage: 0.21, Type: "E", VATTransactionType: "P", Charged: false }],
        "financial/Journals": [{ Code: "60", Description: "Inkoop", IsBlocked: false }],
        "crm/Accounts": [{ ID: PRIVATE_ID, Name: "Johan Land (privé)" }, { ID: VENDOR_ID, Name: "Anthropic Ireland" }],
      }[resource];
      return { d: { results: data ?? [] } };
    },
  };
  const realFetch = global.fetch;
  const claudeCalls = { identify: 0, read: 0 };
  global.fetch = async (url, init) => {
    if (!String(url).startsWith("https://api.anthropic.com")) return realFetch(url, init);
    const identify = Boolean(JSON.parse(init.body).output_config.format.schema.properties.buyerName);
    claudeCalls[identify ? "identify" : "read"]++;
    const out = identify
      ? { vendorName: "Anthropic Ireland, Limited", buyerName: "GBL B.V.", buyerVatNumber: "NL 8154.78069 B01", buyerKvk: "" }
      : { vendorName: "Anthropic Ireland, Limited", invoiceNumber: "INV-1", invoiceDate: "2026-12-01", dueDate: "", totalInclVat: 121,
          lines: [{ description: "Abonnement", amountExclVat: 100, glCode: "4000", vatCode: "2" }],
          documentKind: "factuur", paymentCue: "kaart", paymentEvidence: "Visa 4242", remarks: "",
          vendorAddress: "Marsweg 40", vendorPostcode: "8013 PD", vendorCity: "Zwolle", vendorCountry: "NL", vendorIban: "NL91 ABNA 0417 1643 00",
          paymentTermText: "Betaling binnen 14 dagen", paymentTermDays: 14, paymentTermEndOfMonth: false, paymentTermDiscountPercent: 0, paymentTermDiscountDays: 0, paymentTermCollection: false };
    return new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(out) }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const app = express();
  registerReceiptRoutes(app, { ...config, receipts: { appOrigin: "https://app.test", tenantId: "t", clientId: "c", anthropicApiKey: "k", allowedUsers: ["johan@juvion.nl"], model: "m" } }, readClient);
  const server = app.listen(0);
  const post = (query, body) =>
    realFetch(`http://127.0.0.1:${server.address().port}/api/receipts?${query}`, { method: "POST", headers: { Authorization: "Bearer x", "Content-Type": "application/pdf" }, body }).then((r) => r.json());

  const auto = await post("name=f.pdf", pdf("auto"));
  assert.equal(auto.division, "1"); // koper op de factuur = GBL (btw-nummer)
  assert.equal(auto.divisionName, "GBL B.V.");
  assert.match(auto.detection.division, /btw-nummer/);
  assert.equal(auto.paidVia, "Zakelijke creditcard"); // document zegt kaart, nog geen gewoonte
  assert.equal(auto.supplierId, VENDOR_ID);
  assert.equal(auto.divisions.length, 2);
  assert.deepEqual(auto.vendorDetails, { addressLine1: "Marsweg 40", postcode: "8013 PD", city: "Zwolle", country: "NL", iban: "NL91ABNA0417164300" });
  assert.equal(auto.paymentCondition, "14"); // de factuur noemt 14 dagen, de standaard van de crediteur (30) wijkt daarvoor
  assert.deepEqual(auto.paymentConditions.map((c) => c.code), ["14", "30"]);
  assert.match(auto.detection.paymentCondition, /14 dagen/);
  assert.equal(auto.supplierHasBank, false); // deze crediteur heeft nog geen bankrekening in Exact
  const getJson = (p) => realFetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: { Authorization: "Bearer x" } }).then((r) => r.json());
  assert.deepEqual(await getJson(`/api/supplier-info?division=1&supplierId=${VENDOR_ID}`), { hasBank: false, paymentCondition: "30" });
  assert.deepEqual(await getJson(`/api/supplier-info?division=1&supplierId=${PRIVATE_ID}`), { hasBank: true, paymentCondition: "" });
  assert.deepEqual(await getJson("/api/supplier-info?division=1&supplierId=geen-guid"), { hasBank: false, paymentCondition: "" }); // geen vrije tekst in een filter
  const eigen = await post(`division=1&paidVia=${encodeURIComponent("Eigen rekening")}&uploadId=${auto.uploadId}`);
  assert.equal(eigen.paidVia, "Eigen rekening");
  assert.equal(eigen.supplierId, PRIVATE_ID); // privé betaald: crediteur is de privérekening
  assert.equal(eigen.detection.paidVia, undefined); // zelf gekozen, dus geen uitleg
  assert.deepEqual(claudeCalls, { identify: 1, read: 1 }); // wisselen van betaalwijze leest niet opnieuw uit
  assert.match((await post("division=99&name=f.pdf", pdf("x"))).error, /Onbekend bedrijf/);
  server.close();
  global.fetch = realFetch;

  fs.rmSync(dir, { recursive: true, force: true });
  console.log("booking tests: ok");
})();
