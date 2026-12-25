// Memoriaalpost van voorbereiden tot boeken, tegen een nagebootste Exact. Geen netwerk nodig.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createJournal } = require("../dist/journal.js");

const GL = {
  "11111111-1111-1111-1111-111111111111": { Code: "4000", Description: "Brutolonen", BalanceType: "W" },
  "22222222-2222-2222-2222-222222222222": { Code: "4100", Description: "Sociale lasten", BalanceType: "W" },
  "33333333-3333-3333-3333-333333333333": { Code: "1610", Description: "Te betalen nettolonen", BalanceType: "B" },
  "44444444-4444-4444-4444-444444444444": { Code: "1500", Description: "Af te dragen loonheffing", BalanceType: "B" },
};
const [BRUTO, SOC, NETTO, LH] = Object.keys(GL);

const posted = [];
const client = {
  getDivision: async () => "123",
  async request(method, resource, { query, body } = {}) {
    if (method === "POST" && resource === "generaljournalentry/GeneralJournalEntries") {
      posted.push(body);
      return { d: { EntryID: "e" + posted.length, EntryNumber: 26000000 + posted.length } };
    }
    if (resource === "financial/Journals") return { d: { results: [{ Code: "90 ", Description: "Memoriaal", IsBlocked: false }] } };
    if (resource === "financial/GLAccounts") {
      const id = /guid'([^']+)'/.exec(query.$filter)[1];
      return { d: { results: GL[id] ? [{ ID: id, IsBlocked: false, ...GL[id] }] : [] } };
    }
    if (resource === "financialtransaction/TransactionLines") {
      const ref = /startswith\(Description,'([^']+)'\)/.exec(query.$filter)[1];
      const hit = posted.flatMap((p) => p.GeneralJournalEntryLines).find((l) => l.Description.startsWith(ref));
      return { d: { results: hit ? [{ EntryNumber: 1, Description: hit.Description }] : [] } };
    }
    throw new Error(`onverwacht: ${method} ${resource}`);
  },
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-"));
const config = { tokenStorePath: path.join(dir, "tokens.json"), allowWrite: true };
const j = createJournal(config, client);

const lines = (scale = 1) => [
  { glAccountId: BRUTO, debit: 5000 * scale, description: "Brutoloon" },
  { glAccountId: SOC, debit: 1200 * scale },
  { glAccountId: NETTO, credit: 4100 * scale },
  { glAccountId: LH, credit: 2100 * scale },
];
const base = { division: "123", journal: "90", template: "loon", date: "2026-12-31" };

(async () => {
  // Niet in evenwicht of verkeerd totaal: weigeren
  await assert.rejects(j.prepare({ ...base, reference: "Loon 2026-12", lines: [...lines().slice(0, 3)] }), /niet in evenwicht/);
  await assert.rejects(j.prepare({ ...base, reference: "Loon 2026-12", expectedTotal: 6000, lines: lines() }), /wijkt af/);
  await assert.rejects(j.prepare({ ...base, journal: "70", reference: "Loon 2026-12", lines: lines() }), /niet gevonden/);

  // Eerste keer: voorbeeld, maar niet automatisch
  const p = await j.prepare({ ...base, reference: "Loon 2026-12", expectedTotal: 6200, lines: lines() });
  assert.equal(p.totals.debit, 6200);
  assert.equal(p.autoEligible, false);
  await assert.rejects(j.commit({ draftId: p.draftId, division: "123", auto: true }), /Niet geschikt/);
  const c = await j.commit({ draftId: p.draftId, division: "123" });
  assert.equal(c.booked, true);
  assert.deepEqual(posted[0].GeneralJournalEntryLines.map((l) => l.AmountFC), [5000, 1200, -4100, -2100]);
  assert.equal(posted[0].JournalCode, "90");
  assert.ok(posted[0].GeneralJournalEntryLines.every((l) => l.Description.startsWith("Loon 2026-12 ")));

  // Dezelfde referentie nog eens: geweigerd
  await assert.rejects(j.prepare({ ...base, reference: "Loon 2026-12", lines: lines() }), /al geboekt/);
  // Een concept kan maar één keer geboekt worden
  await assert.rejects(j.commit({ draftId: p.draftId, division: "123" }), /niet gevonden of verlopen/);

  // Na drie maanden met de hand mag een vergelijkbare vierde automatisch
  for (const m of ["2027-01", "2027-02"]) {
    const d = await j.prepare({ ...base, date: `${m}-28`, reference: `Loon ${m}`, lines: lines(1.02) });
    await j.commit({ draftId: d.draftId, division: "123" });
  }
  const april = await j.prepare({ ...base, date: "2027-03-31", reference: "Loon 2027-03", lines: lines(1.01) });
  assert.equal(april.autoEligible, true, april.autoBlockedBecause.join("; "));
  // Een maand met bonus (veel hoger) blijft handwerk
  const bonus = await j.prepare({ ...base, date: "2027-03-31", reference: "Loon 2027-03b", lines: lines(1.6) });
  assert.equal(bonus.autoEligible, false);
  const auto = await j.commit({ draftId: april.draftId, division: "123", auto: true });
  assert.equal(auto.booked, true);

  // Zonder ALLOW_WRITE wordt nooit geboekt
  const ro = createJournal({ ...config, allowWrite: false }, client);
  const d = await ro.prepare({ ...base, reference: "Loon 2027-04", lines: lines() });
  await assert.rejects(ro.commit({ draftId: d.draftId, division: "123" }), /Schrijven staat uit/);

  const audit = fs.readFileSync(path.join(dir, "audit.log"), "utf-8").trim().split("\n").map(JSON.parse);
  assert.ok(audit.some((e) => e.event === "commit-done" && e.kind === "journal"));
  console.log("journal-flow: alle tests geslaagd");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
