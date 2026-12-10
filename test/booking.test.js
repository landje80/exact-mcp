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

console.log("booking tests: ok");
