// Memoriaal/loonjournaalpost: rekenregels en beslislogica. Geen Exact-verbinding nodig.
"use strict";
const assert = require("node:assert/strict");
const { lineAmount, balance, journalSignature, journalAutoEligibility, templateKey } = require("../dist/journal.js");

// Debet positief, credit negatief; precies één bedragveld per regel.
assert.equal(lineAmount({ debit: 100 }), 100);
assert.equal(lineAmount({ credit: 40.005 }), -40.01);
assert.equal(lineAmount({ amount: -12.5 }), -12.5);
assert.throws(() => lineAmount({ debit: 1, credit: 1 }));
assert.throws(() => lineAmount({}));
assert.throws(() => lineAmount({ debit: 0 }));
assert.throws(() => lineAmount({ credit: -5 }));

// Evenwicht op de cent
assert.deepEqual(balance([5000, 1200.4, -4100, -2100.4]), { debit: 6200.4, credit: 6200.4, difference: 0, balanced: true });
assert.equal(balance([100, -99.99]).balanced, false);
// Zwevendekommagetallen mogen geen vals verschil geven
assert.equal(balance([0.1, 0.2, -0.3]).balanced, true);

// Volgorde maakt niet uit; dezelfde rekening twee keer aan dezelfde kant telt één keer
const loon = [
  { glAccountId: "bruto", amount: 5000 },
  { glAccountId: "sociale-lasten", amount: 1200 },
  { glAccountId: "netto", amount: -4100 },
  { glAccountId: "loonheffing", amount: -2100 },
];
const sig = journalSignature(loon);
assert.equal(journalSignature([...loon].reverse()), sig);
assert.notEqual(journalSignature([{ glAccountId: "bruto", amount: -5000 }, ...loon.slice(1)]), sig);

const prev = (debit, s = sig, journal = "90") => ({ journal, sig: s, debit });
const draft = { journal: "90", sig, debit: 6200 };

// Te weinig historie: nooit automatisch (de eerste drie maanden met de hand)
assert.equal(journalAutoEligibility([], draft).eligible, false);
assert.equal(journalAutoEligibility([prev(6100), prev(6150)], draft).eligible, false);
// Drie vergelijkbare maanden: automatisch toegestaan
assert.deepEqual(journalAutoEligibility([prev(6100), prev(6150), prev(6300)], draft), { eligible: true, reasons: [] });
// Andere rekeningen, ander dagboek of een uitschieter blokkeren
assert.equal(journalAutoEligibility([prev(6100, "x"), prev(6150), prev(6300)], draft).eligible, false);
assert.equal(journalAutoEligibility([prev(6100), prev(6150), prev(6300, sig, "91")], draft).eligible, false);
assert.equal(journalAutoEligibility([prev(6100), prev(6150), prev(6300)], { ...draft, debit: 9000 }).eligible, false); // bv. eindafrekening of bonus
assert.equal(journalAutoEligibility([prev(6100), prev(6150), prev(6300)], { ...draft, debit: 3000 }).eligible, false);

assert.equal(templateKey(" Loon "), "loon");
assert.equal(templateKey("Loon NiceLunch!"), "loon-nicelunch");

console.log("journal: alle tests geslaagd");
