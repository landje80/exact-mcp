// Memoriaalboekingen (GeneralJournalEntries), bedoeld voor de loonjournaalpost van Securex.
// Zelfde opzet als de inkoopfacturen: prepare (boekt niets) -> commit (boekt), audit.log, concepten 30 min.
// Alleen in dist/ (CommonJS); src/ bevat deze module bewust niet.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { z } = require("zod");
const { createBooking } = require("./booking.js");

const GENERAL_JOURNAL_TYPE = 90; // financial/Journals: 90 = memoriaal
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DRAFT_TTL_MS = 30 * 60 * 1000;
// Automatisch boeken mag pas na een paar keer dezelfde post met de hand:
const AUTO_MIN_HISTORY = 3;
const AUTO_AMOUNT_BAND = [0.8, 1.25]; // totaal debet t.o.v. de mediaan van eerdere posten
const MAX_HISTORY = 24;

const round2 = (n) => Math.round(n * 100) / 100;
const trim = (s) => String(s ?? "").trim();
const quote = (s) => String(s).replace(/'/g, "''");
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (err) => ({ isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] });

// ---------------------------------------------------------------------------
// Zuivere logica (getest in test/journal.test.js)
// ---------------------------------------------------------------------------

/** Debet positief, credit negatief (zo verwacht Exact AmountFC). Precies één van debit/credit of amount. */
function lineAmount(l) {
  const given = ["amount", "debit", "credit"].filter((k) => l[k] !== undefined && l[k] !== null);
  if (given.length !== 1) throw new Error("Geef per regel precies één van: debit, credit of amount.");
  const v = Number(l[given[0]]);
  if (!Number.isFinite(v) || v === 0) throw new Error("Een regel heeft bedrag 0 of geen getal.");
  if (given[0] !== "amount" && v < 0) throw new Error("Debet en credit zijn positieve bedragen; gebruik amount voor een teken.");
  return round2(given[0] === "credit" ? -v : v);
}

/** Totalen en of de post in evenwicht is (op de cent). */
function balance(amounts) {
  const debit = round2(amounts.filter((a) => a > 0).reduce((s, a) => s + a, 0));
  const credit = round2(-amounts.filter((a) => a < 0).reduce((s, a) => s + a, 0));
  return { debit, credit, difference: round2(debit - credit), balanced: Math.abs(debit - credit) < 0.005 };
}

/** Welke rekeningen, aan welke kant: dezelfde opbouw als vorige maand? */
function journalSignature(lines) {
  return [...new Set(lines.map((l) => `${l.glAccountId}|${l.amount > 0 ? "D" : "C"}`))].sort().join(",");
}

/** history: eerdere posten van hetzelfde sjabloon in deze administratie (nieuwste eerst). */
function journalAutoEligibility(history, draft) {
  const reasons = [];
  if (history.length < AUTO_MIN_HISTORY) reasons.push(`slechts ${history.length} eerdere posten van dit sjabloon (minimaal ${AUTO_MIN_HISTORY})`);
  if (history.length && history.some((h) => h.journal !== draft.journal)) reasons.push("dagboek wijkt af van eerdere posten");
  if (history.length && history.slice(0, AUTO_MIN_HISTORY).some((h) => h.sig !== draft.sig)) {
    reasons.push("rekeningen of debet/credit-verdeling wijken af van de vorige posten");
  }
  if (history.length) {
    const totals = history.map((h) => h.debit).sort((a, b) => a - b);
    const median = totals[Math.floor(totals.length / 2)];
    if (draft.debit < median * AUTO_AMOUNT_BAND[0] || draft.debit > median * AUTO_AMOUNT_BAND[1]) {
      reasons.push(`totaal ${draft.debit} ligt buiten de gebruikelijke bandbreedte (mediaan ${median})`);
    }
  }
  return { eligible: reasons.length === 0, reasons };
}

/** Sjabloon-sleutel: letters, cijfers en streepjes, zodat "Loon" en "loon " hetzelfde zijn. */
const templateKey = (s) => trim(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// ---------------------------------------------------------------------------

function createJournal(config, client) {
  const { get, assertDivision } = createBooking(config, client);
  const dir = path.dirname(config.tokenStorePath);
  const draftsFile = path.join(dir, "journal-drafts.json");
  const historyFile = path.join(dir, "journal-history.json");
  const auditFile = path.join(dir, "audit.log");

  const readJson = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch {
      return fallback;
    }
  };
  const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  const audit = (entry) => fs.appendFileSync(auditFile, JSON.stringify({ ts: new Date().toISOString(), kind: "journal", ...entry }) + "\n", { mode: 0o600 });
  const loadDrafts = () => readJson(draftsFile, {});
  const saveDrafts = (drafts) => {
    const now = Date.now();
    for (const id of Object.keys(drafts)) if (drafts[id].expiresAt < now) delete drafts[id];
    writeJson(draftsFile, drafts);
  };
  const historyKey = (division, template) => `${division}:${template}`;
  const historyFor = (division, template) => readJson(historyFile, {})[historyKey(division, template)] ?? [];

  /** Al geboekt? Eerst onze eigen lijst, dan Exact zelf (regels in het dagboek die met de referentie beginnen). */
  async function findDuplicate(division, journal, reference) {
    const known = Object.values(readJson(historyFile, {})).flat().find((h) => String(h.division) === String(division) && h.reference === reference);
    if (known) return { entryNumber: known.entryNumber, source: "eerder via deze server geboekt" };
    try {
      const [line] = await get("financialtransaction/TransactionLines", {
        $filter: `JournalCode eq '${quote(journal)}' and startswith(Description,'${quote(reference)}') eq true`,
        $select: "EntryNumber,Date,Description",
        $top: 1,
      }, division);
      return line ? { entryNumber: line.EntryNumber, source: "gevonden in Exact" } : null;
    } catch {
      return { unknown: true };
    }
  }

  async function prepare(a) {
    const template = templateKey(a.template);
    if (!template) throw new Error("Geef een sjabloon, bijvoorbeeld 'loon'.");
    const reference = trim(a.reference).slice(0, 30);
    if (reference.length < 3) throw new Error("Geef een referentie van minstens 3 tekens, bijvoorbeeld 'Loon 2026-12'.");

    const journals = await get("financial/Journals", { $filter: `Type eq ${GENERAL_JOURNAL_TYPE}`, $select: "Code,Description,IsBlocked" }, a.division);
    const journal = journals.find((j) => trim(j.Code) === trim(a.journal));
    if (!journal || journal.IsBlocked) {
      throw new Error(`Memoriaal '${a.journal}' niet gevonden of geblokkeerd. Beschikbaar: ${journals.map((j) => trim(j.Code)).join(", ") || "geen"}`);
    }

    const warnings = [];
    const lines = [];
    for (const l of a.lines) {
      if (!GUID.test(l.glAccountId)) throw new Error(`Ongeldige grootboek-ID: ${l.glAccountId}`);
      const [gl] = await get("financial/GLAccounts", { $filter: `ID eq guid'${l.glAccountId}'`, $select: "ID,Code,Description,BalanceType,IsBlocked" }, a.division);
      if (!gl) throw new Error(`Grootboekrekening ${l.glAccountId} niet gevonden in deze administratie.`);
      if (gl.IsBlocked) throw new Error(`Grootboekrekening ${trim(gl.Code)} is geblokkeerd.`);
      if (l.accountId && !GUID.test(l.accountId)) throw new Error(`Ongeldige relatie-ID: ${l.accountId}`);
      const amount = lineAmount(l);
      const text = trim(l.description) || gl.Description;
      lines.push({ glAccountId: gl.ID, glCode: trim(gl.Code), glDescription: gl.Description, amount, accountId: l.accountId, description: `${reference} ${text}`.slice(0, 60) });
    }
    if (lines.length < 2) throw new Error("Een memoriaalpost heeft minstens twee regels.");

    const totals = balance(lines.map((l) => l.amount));
    if (!totals.balanced) throw new Error(`De post is niet in evenwicht: debet ${totals.debit}, credit ${totals.credit}, verschil ${totals.difference}.`);
    if (a.expectedTotal !== undefined && Math.abs(round2(a.expectedTotal) - totals.debit) >= 0.005) {
      throw new Error(`Totaal debet ${totals.debit} wijkt af van het totaal op het loonjournaal (${round2(a.expectedTotal)}).`);
    }

    const dup = await findDuplicate(a.division, trim(journal.Code), reference);
    if (dup?.unknown) warnings.push("Exact kon niet controleren of deze referentie al geboekt is; controleer dat zelf.");
    else if (dup) throw new Error(`Referentie '${reference}' is al geboekt (boekstuk ${dup.entryNumber ?? "?"}, ${dup.source}). Kies een andere referentie als dit echt een nieuwe post is.`);

    const history = historyFor(a.division, template);
    const sig = journalSignature(lines);
    const auto = journalAutoEligibility(history, { journal: trim(journal.Code), sig, debit: totals.debit });
    if (dup?.unknown) {
      auto.eligible = false;
      auto.reasons.push("dubbelcontrole in Exact niet gelukt");
    }
    const previous = history[0];
    if (previous && previous.sig !== sig) warnings.push(`Andere rekeningen dan de vorige post (${previous.reference}).`);

    const payload = {
      JournalCode: trim(journal.Code),
      GeneralJournalEntryLines: lines.map((l) => ({
        GLAccount: l.glAccountId,
        AmountFC: l.amount,
        Date: `${a.date}T00:00:00`,
        Description: l.description,
        ...(l.accountId && { Account: l.accountId }),
      })),
    };
    const draftId = crypto.randomBytes(4).toString("hex");
    const preview = {
      draftId,
      division: a.division,
      journal: `${trim(journal.Code)} ${journal.Description}`,
      template,
      reference,
      date: a.date,
      lines: lines.map((l) => ({ gl: `${l.glCode} ${l.glDescription}`, debit: l.amount > 0 ? l.amount : null, credit: l.amount < 0 ? -l.amount : null, description: l.description })),
      totals,
      warnings,
      autoEligible: auto.eligible,
      autoBlockedBecause: auto.reasons,
      expiresInMinutes: DRAFT_TTL_MS / 60000,
    };
    const drafts = loadDrafts();
    drafts[draftId] = { division: a.division, template, reference, sig, debit: totals.debit, payload, preview, autoEligible: auto.eligible, autoReasons: auto.reasons, expiresAt: Date.now() + DRAFT_TTL_MS };
    saveDrafts(drafts);
    audit({ event: "prepare", by: a.by, division: a.division, draftId, template, reference, debit: totals.debit });
    return preview;
  }

  async function commit({ draftId, division, auto, by }) {
    if (!config.allowWrite) throw new Error("Schrijven staat uit (ALLOW_WRITE).");
    const drafts = loadDrafts();
    const draft = drafts[draftId];
    if (!draft || draft.expiresAt < Date.now()) throw new Error("Voorbeeld niet gevonden of verlopen. Bereid de post opnieuw voor.");
    if (String(draft.division) !== String(division)) throw new Error(`Voorbeeld is voor administratie ${draft.division}, niet ${division}.`);
    if (auto && !draft.autoEligible) throw new Error(`Niet geschikt voor automatisch boeken: ${draft.autoReasons.join("; ")}. Leg het voorbeeld aan de gebruiker voor.`);

    const dup = await findDuplicate(division, draft.payload.JournalCode, draft.reference);
    if (dup && !dup.unknown) throw new Error(`Referentie '${draft.reference}' is inmiddels al geboekt (boekstuk ${dup.entryNumber ?? "?"}).`);
    if (dup?.unknown && auto) throw new Error("Dubbelcontrole in Exact niet gelukt; niet automatisch geboekt.");

    audit({ event: "commit-start", by, division, draftId, auto: !!auto, payload: draft.payload });
    let res;
    try {
      res = await client.request("POST", "generaljournalentry/GeneralJournalEntries", { body: draft.payload, division });
    } catch (err) {
      audit({ event: "commit-failed", draftId, error: String(err.message).slice(0, 500) });
      throw err;
    }
    delete drafts[draftId];
    saveDrafts(drafts);
    const created = res?.d ?? {};
    try {
      const all = readJson(historyFile, {});
      const key = historyKey(division, draft.template);
      all[key] = [
        { division: String(division), reference: draft.reference, journal: draft.payload.JournalCode, sig: draft.sig, debit: draft.debit, entryNumber: created.EntryNumber, at: new Date().toISOString() },
        ...(all[key] ?? []),
      ].slice(0, MAX_HISTORY);
      writeJson(historyFile, all);
      audit({ event: "commit-done", draftId, entryId: created.EntryID, entryNumber: created.EntryNumber });
    } catch {
      // De boeking is gelukt; een mislukte registratie mag dat niet verbergen.
    }
    return { booked: true, entryId: created.EntryID, entryNumber: created.EntryNumber, reference: draft.reference, totals: draft.preview.totals };
  }

  return { prepare, commit, historyFor, assertDivision };
}

function registerJournalTools(server, config, client, ctx = {}) {
  const { prepare, commit, historyFor, assertDivision } = createJournal(config, client);

  server.tool(
    "suggest_journal_entry",
    "Toont de laatste memoriaalposten van een sjabloon (bv. 'loon') in een administratie: dagboek, rekeningen en totalen. Gebruik dit om de loonjournaalpost van deze maand op dezelfde manier op te bouwen. Rekening-ID's haal je met find_gl_account.",
    {
      division: z.coerce.number().int().positive(),
      template: z.string().min(2).describe("Sjabloon, bv. 'loon'."),
    },
    async ({ division, template }) => {
      try {
        return ok({ template: templateKey(template), previous: historyFor(String(division), templateKey(template)).slice(0, 6) });
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.tool(
    "prepare_journal_entry",
    "Bereidt een memoriaalpost voor (er wordt NIETS geboekt), bv. de loonjournaalpost uit het Securex-loonjournaal. Controleert dagboek (memoriaal, type 90), grootboekrekeningen, evenwicht debet/credit, het totaal op het loonjournaal en dubbele referenties, en geeft een voorbeeld met draftId. Toon het voorbeeld en boek met commit_journal_entry. Debet en credit zijn positieve bedragen.",
    {
      division: z.coerce.number().int().positive().describe("Administratie; moet de actieve administratie zijn."),
      journal: z.string().describe("Code van het memoriaal, uit list_journals met type 90."),
      template: z.string().min(2).describe("Soort post, bv. 'loon'. Bepaalt met welke eerdere posten vergeleken wordt."),
      reference: z.string().min(3).max(30).describe("Unieke referentie, bv. 'Loon 2026-12'. Komt voor elke regelomschrijving en wordt gebruikt voor de dubbelcontrole."),
      date: z.string().regex(DATE).describe("Boekdatum, YYYY-MM-DD (meestal de laatste dag van de loonperiode)."),
      expectedTotal: z.coerce.number().positive().optional().describe("Totaal debet volgens het loonjournaal, voor controle."),
      lines: z
        .array(
          z.object({
            glAccountId: z.string().describe("ID (GUID) van de grootboekrekening, uit find_gl_account."),
            debit: z.coerce.number().positive().optional(),
            credit: z.coerce.number().positive().optional(),
            amount: z.coerce.number().optional().describe("Alternatief: debet positief, credit negatief."),
            description: z.string().max(60).optional().describe("Bv. 'Brutoloon' of 'Af te dragen loonheffing'."),
            accountId: z.string().optional().describe("Relatie-ID, alleen nodig bij een debiteuren- of crediteurenrekening."),
          })
        )
        .min(2)
        .max(60),
    },
    async (a) => {
      try {
        await assertDivision(a.division);
        return ok(await prepare({ ...a, division: String(a.division), by: ctx.user }));
      } catch (err) {
        return fail(err);
      }
    }
  );

  if (!config.allowWrite) return;

  server.tool(
    "commit_journal_entry",
    "Boekt een met prepare_journal_entry voorbereide memoriaalpost definitief in Exact. Alleen na akkoord van de gebruiker. Met auto:true weigert de server, tenzij dezelfde post al minstens 3 keer met dezelfde rekeningen en een vergelijkbaar totaal via deze server is geboekt (autoEligible in het voorbeeld).",
    {
      draftId: z.string(),
      division: z.coerce.number().int().positive(),
      auto: z.boolean().optional().describe("true = geen menselijke goedkeuring (alleen bij autoEligible)."),
    },
    async ({ draftId, division, auto }) => {
      try {
        await assertDivision(division);
        return ok(await commit({ draftId, division: String(division), auto, by: ctx.user }));
      } catch (err) {
        return fail(err);
      }
    }
  );
}

module.exports = { registerJournalTools, createJournal, lineAmount, balance, journalSignature, journalAutoEligibility, templateKey };
