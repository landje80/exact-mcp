// Opzoektools + voorbereiden/boeken van inkoopfacturen (PurchaseEntries).
// Alleen in dist/ (CommonJS); src/ bevat deze module bewust niet.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { z } = require("zod");
const { readUpload } = require("./uploads.js");

const PURCHASE_INVOICE_DOCUMENT_TYPE = 20; // documents/DocumentTypes
const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DRAFT_TTL_MS = 30 * 60 * 1000;
const PAGE_SIZE = 60; // Exact levert max 60 regels per pagina
// Automatisch boeken (auto:true) mag alleen bij een aantoonbaar routinematige factuur:
const AUTO_MIN_HISTORY = 3;
const AUTO_AMOUNT_BAND = [0.5, 1.5]; // netto bedrag t.o.v. de mediaan van eerdere facturen
const AUTO_MIN_PATTERN_SHARE = 0.8;

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (err) => ({
  isError: true,
  content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
});
const quote = (s) => String(s).replace(/'/g, "''");
const guid = (s) => {
  if (!GUID.test(s)) throw new Error(`Ongeldige GUID: ${s}`);
  return s;
};
const round2 = (n) => Math.round(n * 100) / 100;
// Exact geeft d.results terug, maar een kale array als d zodra $top is meegegeven.
const rows = (data) => data?.d?.results ?? (Array.isArray(data?.d) ? data.d : []);
const strip = ({ __metadata, ...rest }) => rest;
const trim = (s) => String(s ?? "").trim();
/**
 * Vervaldatum volgens een betalingsconditie van Exact: factuurdatum, of bij endOfMonths = n het einde van de
 * maand n maanden na de factuurmaand (Exacts eigen voorbeeld: 17-01 met 2 geeft 31-03), plus het aantal dagen.
 */
function dueDateFor(invoiceDate, days, endOfMonths = 0) {
  const [y, m, d] = invoiceDate.split("-").map(Number);
  const base = endOfMonths > 0 ? new Date(Date.UTC(y, m - 1 + endOfMonths + 1, 0)) : new Date(Date.UTC(y, m - 1, d));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

const normalizeIban = (v) => String(v ?? "").replace(/\s+/g, "").toUpperCase();
/** IBAN-controle: opbouw en controlegetal (mod 97), zodat een verkeerd gelezen nummer niet in Exact belandt. */
function validIban(value) {
  const iban = normalizeIban(value);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => c.charCodeAt(0) - 55);
  return BigInt(digits) % 97n === 1n;
}

/** Gegevens voor een nieuwe crediteur, schoongemaakt; een ongeldig IBAN stopt de boeking voordat er iets wordt aangemaakt. */
function supplierDetails(raw) {
  const country = String(raw?.country ?? "").trim().toUpperCase();
  const iban = normalizeIban(raw?.iban);
  if (iban && !validIban(iban)) throw new Error("Het IBAN van de nieuwe crediteur klopt niet (controlegetal). Verbeter het of laat het leeg.");
  const clean = (v, max) => String(v ?? "").trim().slice(0, max);
  return {
    AddressLine1: clean(raw?.addressLine1, 100),
    Postcode: clean(raw?.postcode, 20),
    City: clean(raw?.city, 100),
    Country: /^[A-Z]{2}$/.test(country) ? country : "",
    iban,
  };
}

/** "J.E. Land Holding B.V." en "J E Land Holding" worden hetzelfde; rechtsvorm telt niet mee. */
const normalizeName = (s) =>
  trim(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\b(b v|n v|v o f|bv|nv|vof)\b/g, " ").replace(/\s+/g, "");
// Exact geeft BTW-percentages als breuk (0,21 = 21%), niet als 21.
// Een creditnota (negatief netto) krijgt precies het spiegelbeeld van de btw van de gewone factuur.
const vatAmount = (net, rate) => Math.sign(net) * round2(Math.abs(net) * rate);

// ---------------------------------------------------------------------------
// Zuivere logica (getest in test/booking.test.js)
// ---------------------------------------------------------------------------

function signature(lines) {
  return lines.map((l) => `${l.gl}|${trim(l.vat)}`).sort().join(",");
}

function mostCommon(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = [null, 0];
  for (const [v, c] of counts) if (c > best[1]) best = [v, c];
  return best;
}

/** Vat eerdere boekingen (nieuwste eerst) van één leverancier samen tot een patroon. */
function analyzeHistory(entries, lines) {
  const items = entries.map((e) => {
    const ls = lines.filter((l) => l.EntryID === e.EntryID);
    return {
      journal: trim(e.Journal),
      net: round2(ls.reduce((s, l) => s + l.AmountFC, 0)),
      sig: signature(ls.map((l) => ({ gl: l.GLAccount, vat: l.VATCode }))),
      lines: ls.map((l) => ({
        glAccountId: l.GLAccount,
        glCode: trim(l.GLAccountCode),
        glDescription: l.GLAccountDescription,
        vatCode: trim(l.VATCode),
      })),
    };
  });
  const n = items.length;
  const [journal, journalCount] = mostCommon(items.map((i) => i.journal));
  const [sig, sigCount] = mostCommon(items.map((i) => i.sig));
  const nets = items.map((i) => i.net).sort((a, b) => a - b);
  return {
    count: n,
    journal,
    journalShare: n ? journalCount / n : 0,
    dominantSig: sig,
    sigShare: n ? sigCount / n : 0,
    usualLines: items.find((i) => i.sig === sig)?.lines ?? [],
    net: n ? { min: nets[0], median: nets[Math.floor(nets.length / 2)], max: nets[nets.length - 1], last: items[0].net } : null,
  };
}

/** draft = { journal, sig, net }. Geeft terug of automatisch boeken verantwoord is. */
function autoEligibility(a, draft, truncated = false) {
  const reasons = [];
  if (truncated) reasons.push("historie onvolledig (meer regels dan één pagina)");
  if (draft.net < 0) reasons.push("creditnota: altijd handmatig bevestigen");
  if (a.count < AUTO_MIN_HISTORY) reasons.push(`slechts ${a.count} eerdere boekingen (minimaal ${AUTO_MIN_HISTORY})`);
  if (a.count && (a.journalShare < 1 || a.journal !== draft.journal)) reasons.push("dagboek wijkt af van eerdere boekingen");
  if (a.count && (a.sigShare < AUTO_MIN_PATTERN_SHARE || a.dominantSig !== draft.sig)) {
    reasons.push("grootboekrekening/BTW-verdeling wijkt af van het gebruikelijke patroon");
  }
  if (a.net && (draft.net < a.net.median * AUTO_AMOUNT_BAND[0] || draft.net > a.net.median * AUTO_AMOUNT_BAND[1])) {
    reasons.push(`netto bedrag ${draft.net} ligt buiten de gebruikelijke bandbreedte (mediaan ${a.net.median})`);
  }
  return { eligible: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------

/** Kern van opzoeken en boeken; gebruikt door de MCP-tools en door de bonnetjes-app (receipts.js). */
function createBooking(config, client) {
  const dir = path.dirname(config.tokenStorePath);
  const draftsFile = path.join(dir, "drafts.json");
  const auditFile = path.join(dir, "audit.log");

  // Rechten 600: deze map kan door de webserver bereikbaar zijn (zie README).
  const audit = (entry) =>
    fs.appendFileSync(auditFile, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
  const loadDrafts = () => {
    try {
      return JSON.parse(fs.readFileSync(draftsFile, "utf-8"));
    } catch {
      return {};
    }
  };
  const saveDrafts = (drafts) => {
    const now = Date.now();
    for (const id of Object.keys(drafts)) if (drafts[id].expiresAt < now) delete drafts[id];
    fs.writeFileSync(draftsFile, JSON.stringify(drafts), { mode: 0o600 });
  };

  const get = (resource, query, division) => client.request("GET", resource, { query, division }).then(rows);

  /** Alle pagina's (Exact levert er 60 per keer). */
  async function getAll(resource, query, division) {
    const all = [];
    let skiptoken;
    for (let page = 0; page < 50; page++) {
      const data = await client.request("GET", resource, { query: { ...query, $skiptoken: skiptoken }, division });
      all.push(...rows(data));
      if (!data?.d?.__next) break;
      skiptoken = new URL(data.d.__next).searchParams.get("$skiptoken");
    }
    return all;
  }

  async function assertDivision(division) {
    const active = String(await client.getDivision());
    if (active !== String(division)) {
      throw new Error(`De actieve administratie is ${active}, niet ${division}. Wissel eerst met set_division.`);
    }
  }

  async function findDuplicate(supplierId, invoiceNumber, division) {
    const [dup] = await get("purchaseentry/PurchaseEntries", {
      $filter: `Supplier eq guid'${guid(supplierId)}' and YourRef eq '${quote(invoiceNumber)}'`,
      $top: 1,
      $select: "EntryID,EntryNumber,EntryDate",
    }, division);
    return dup;
  }

  async function history(supplierId, division) {
    const entries = await get("purchaseentry/PurchaseEntries", {
      $filter: `Supplier eq guid'${guid(supplierId)}'`,
      $orderby: "EntryDate desc",
      $top: 10,
      $select: "EntryID,Journal,EntryDate",
    }, division);
    if (!entries.length) return { analysis: analyzeHistory([], []), truncated: false };
    const lines = await get("purchaseentry/PurchaseEntryLines", {
      $filter: entries.map((e) => `EntryID eq guid'${e.EntryID}'`).join(" or "),
      $select: "EntryID,GLAccount,GLAccountCode,GLAccountDescription,VATCode,AmountFC",
    }, division);
    return { analysis: analyzeHistory(entries, lines), truncated: lines.length >= PAGE_SIZE };
  }

  async function attach(draft, uploadId) {
    const { fileName, content } = readUpload(config, uploadId);
    await client.request("POST", "documents/DocumentAttachments", {
      division: draft.division,
      body: { Document: draft.documentId, FileName: fileName, Attachment: content.toString("base64") },
    });
  }

  async function createDocument(draft) {
    const doc = await client.request("POST", "documents/Documents", {
      division: draft.division,
      body: {
        Subject: draft.payload.Description,
        Type: PURCHASE_INVOICE_DOCUMENT_TYPE,
        Account: draft.payload.Supplier,
        DocumentDate: draft.payload.EntryDate,
      },
    });
    const id = doc?.d?.ID;
    if (!id) throw new Error("Exact gaf geen document-ID terug.");
    return id;
  }

  /**
   * Zorgt dat er een crediteur is met deze naam. Bestaat hij al (ook van een eerdere, half mislukte
   * poging), dan wordt die gebruikt; anders wordt hij aangemaakt en teruggelezen.
   */
  async function ensureSupplier(name, details, division) {
    const hasDetails = Boolean(details && (details.AddressLine1 || details.Postcode || details.City || details.iban));
    const word = name.split(/[\s,]+/).find((w) => w.length >= 3) ?? name;
    const [exact, similar] = await Promise.all([
      get("crm/Accounts", { $filter: `Name eq '${quote(name)}'`, $select: "ID,Name,IsSupplier", $top: 5 }, division),
      get("crm/Accounts", { $filter: `substringof('${quote(word)}',Name) eq true`, $select: "ID,Name,IsSupplier", $top: 30 }, division),
    ]);
    const key = normalizeName(name);
    const same = [...exact, ...similar].filter((c) => normalizeName(c.Name) === key);
    const existing = same.find((c) => c.IsSupplier);
    if (existing) {
      return { id: existing.ID, created: false, notes: hasDetails ? ["Bestaande crediteur gebruikt: adres en IBAN daarvan zijn niet gewijzigd."] : [] };
    }
    if (same.length) {
      throw new Error(`Er bestaat al een relatie '${same[0].Name}' in Exact die niet als crediteur is gemarkeerd. Markeer die in Exact als crediteur en boek daarna opnieuw.`);
    }

    const notes = [];
    const address = Object.fromEntries(
      Object.entries({ AddressLine1: details?.AddressLine1, Postcode: details?.Postcode, City: details?.City, Country: details?.Country }).filter(([, v]) => v)
    );
    let res;
    try {
      res = await client.request("POST", "crm/Accounts", { division, body: { Name: name, IsSupplier: true, ...address } });
    } catch (err) {
      if (!Object.keys(address).length) throw err;
      // Het adres is een extraatje: weigert Exact het, maak de crediteur dan zonder adres aan.
      notes.push(`Adres niet overgenomen, Exact weigerde het: ${String(err.message).slice(0, 150)}`);
      res = await client.request("POST", "crm/Accounts", { division, body: { Name: name, IsSupplier: true } });
    }
    const id = res?.d?.ID;
    if (!id) throw new Error("Exact gaf geen relatie-ID terug. Er is niets geboekt.");
    // Pas boeken als Exact hem echt als crediteur kent.
    const readBack = async () => (await get("crm/Accounts", { $filter: `ID eq guid'${guid(id)}'`, $select: "ID,Name,IsSupplier" }, division))[0];
    let saved = await readBack();
    if (!saved?.IsSupplier) {
      await client.request("PUT", `crm/Accounts(guid'${guid(id)}')`, { division, body: { IsSupplier: true } });
      saved = await readBack();
    }
    if (!saved?.IsSupplier) {
      throw new Error(`Relatie '${name}' is aangemaakt, maar Exact kent hem niet als crediteur. Er is niets geboekt. Markeer hem in Exact als crediteur en boek daarna opnieuw.`);
    }
    // Bankrekening is bij Exact een eigen lijst die aan de relatie hangt; een mislukking houdt de boeking niet tegen.
    if (details?.iban) {
      try {
        await client.request("POST", "crm/BankAccounts", { division, body: { Account: id, BankAccount: details.iban, Main: true } });
      } catch (err) {
        notes.push(`IBAN niet toegevoegd aan de crediteur: ${String(err.message).slice(0, 150)}`);
      }
    }
    return { id, created: true, notes };
  }

  /** Controleert alles en bewaart een concept; boekt niets. Met newSupplierName wordt de crediteur pas bij het boeken aangemaakt. */
  async function prepare(a) {
    const newName = trim(a.newSupplierName).slice(0, 100);
    if (newName && a.supplierId) throw new Error("Kies een bestaande crediteur óf een nieuwe, niet beide.");
    if (!newName && !a.supplierId) throw new Error("Kies een crediteur of geef de naam van de nieuwe crediteur.");
    if (newName.length === 1) throw new Error("De naam van de nieuwe crediteur is te kort.");
    const details = newName ? supplierDetails(a.newSupplierDetails) : undefined;
    const [existing] = newName
      ? []
      : await get("crm/Accounts", { $filter: `ID eq guid'${guid(a.supplierId)}'`, $select: "ID,Name,IsSupplier" }, a.division);
    const supplier = newName ? { Name: newName, IsSupplier: true } : existing;
    if (!supplier) throw new Error("Leverancier niet gevonden in deze administratie.");

    const journals = await get("financial/Journals", { $filter: "Type eq 22", $select: "Code,Description,IsBlocked" }, a.division);
    const journal = journals.find((j) => trim(j.Code) === trim(a.journal));
    if (!journal || journal.IsBlocked) {
      throw new Error(`Inkoopdagboek '${a.journal}' niet gevonden of geblokkeerd. Beschikbaar: ${journals.map((j) => trim(j.Code)).join(", ")}`);
    }

    // Betalingsconditie: moet in deze administratie bestaan; zonder vervaldatum op de factuur volgt die uit de conditie.
    let condition;
    if (trim(a.paymentCondition)) {
      const conditions = await get("cashflow/PaymentConditions", { $select: "Code,Description,PaymentDays,PaymentEndOfMonths" }, a.division);
      condition = conditions.find((c) => trim(c.Code) === trim(a.paymentCondition));
      if (!condition) throw new Error(`Betalingsconditie '${a.paymentCondition}' bestaat niet in deze administratie.`);
    }
    const dueDate = a.dueDate ?? (condition && Number.isInteger(condition.PaymentDays) ? dueDateFor(a.invoiceDate, condition.PaymentDays, condition.PaymentEndOfMonths ?? 0) : undefined);

    const dup = newName ? undefined : await findDuplicate(a.supplierId, a.invoiceNumber, a.division);
    if (dup) throw new Error(`Factuur ${a.invoiceNumber} van ${supplier.Name} is al geboekt (boekstuk ${dup.EntryNumber}).`);

    const extraUploadIds = [...new Set(a.extraUploadIds ?? [])].filter((id) => id !== a.uploadId);
    const attachments = [a.uploadId, ...extraUploadIds].filter(Boolean).map((id) => readUpload(config, id).fileName);
    const attachment = attachments[0] ?? null;

    const warnings = [];
    if (newName) warnings.push(`Nieuwe crediteur: '${newName}' wordt bij het boeken eerst aangemaakt in Exact.`);
    else if (!supplier.IsSupplier) warnings.push("Deze relatie is in Exact niet als leverancier gemarkeerd.");

    const lines = [];
    for (const l of a.lines) {
      const [gl] = await get("financial/GLAccounts", {
        $filter: `ID eq guid'${guid(l.glAccountId)}'`,
        $select: "ID,Code,Description,BalanceType",
      }, a.division);
      if (!gl) throw new Error(`Grootboekrekening ${l.glAccountId} niet gevonden.`);
      if (gl.BalanceType === "B") warnings.push(`Rekening ${trim(gl.Code)} is een balansrekening; controleer of dat bedoeld is.`);
      const candidates = await get("vat/VATCodes", {
        $filter: `startswith(Code,'${quote(trim(l.vatCode))}') eq true`,
        $select: "Code,Percentage,Type,IsBlocked,Charged",
      }, a.division);
      const vat = candidates.find((v) => trim(v.Code) === trim(l.vatCode) && !v.IsBlocked);
      if (!vat) throw new Error(`BTW-code '${l.vatCode}' niet gevonden of geblokkeerd.`);
      if (!["E", "B", "N"].includes(vat.Type)) warnings.push(`BTW-code ${trim(vat.Code)} is niet van het type 'exclusief'; controleer de bedragen.`);
      const net = round2(l.amountExclVat);
      lines.push({
        glAccountId: gl.ID,
        glCode: trim(gl.Code),
        glDescription: gl.Description,
        vatCode: vat.Code,
        vatPct: round2(vat.Percentage * 100),
        net,
        // Btw verlegd: die betaal je niet aan de leverancier; Exact boekt hem zelf aan beide kanten.
        charged: Boolean(vat.Charged),
        vat: vat.Charged ? 0 : vatAmount(net, vat.Percentage),
        description: l.description,
      });
    }

    const net = round2(lines.reduce((s, l) => s + l.net, 0));
    const vat = round2(lines.reduce((s, l) => s + l.vat, 0));
    const gross = round2(net + vat);
    if (gross === 0) throw new Error("Het totaal van de boeking is 0. Controleer de bedragen.");
    // Een creditnota is een boeking met negatieve bedragen in een inkoopdagboek; zo kan Exact hem herkennen.
    if (gross < 0) warnings.push("Dit is een creditnota: de bedragen zijn negatief geboekt in dagboek " + trim(journal.Code) + ". Controleer in Exact of hij als creditnota is vastgelegd.");
    if (a.totalInclVat !== undefined) {
      const diff = round2(gross - a.totalInclVat);
      if (Math.abs(diff) > 0.05) throw new Error(`Berekend totaal ${gross} wijkt ${diff} af van het factuurtotaal ${a.totalInclVat}. Controleer bedragen en BTW-codes.`);
      if (diff !== 0) warnings.push(`Afrondingsverschil ${diff} t.o.v. het factuurtotaal; Exact berekent de BTW zelf.`);
    }

    const { analysis, truncated } = newName ? { analysis: analyzeHistory([], []), truncated: false } : await history(a.supplierId, a.division);
    const auto = autoEligibility(
      analysis,
      { journal: trim(journal.Code), sig: signature(lines.map((l) => ({ gl: l.glAccountId, vat: l.vatCode }))), net },
      truncated
    );

    const description = (a.description ?? `${supplier.Name} ${a.invoiceNumber}`).slice(0, 60);
    const payload = {
      Journal: journal.Code,
      Supplier: a.supplierId,
      EntryDate: `${a.invoiceDate}T00:00:00`,
      ...(dueDate && { DueDate: `${dueDate}T00:00:00` }),
      ...(condition && { PaymentCondition: condition.Code }),
      Description: description,
      YourRef: a.invoiceNumber,
      PurchaseEntryLines: lines.map((l) => ({
        GLAccount: l.glAccountId,
        AmountFC: l.net,
        VATCode: l.vatCode,
        Description: (l.description ?? description).slice(0, 60),
      })),
    };

    const draftId = crypto.randomBytes(4).toString("hex");
    const preview = {
      draftId,
      division: a.division,
      supplier: supplier.Name,
      newSupplier: Boolean(newName),
      journal: `${trim(journal.Code)} ${journal.Description}`,
      invoiceNumber: a.invoiceNumber,
      invoiceDate: a.invoiceDate,
      dueDate: dueDate ?? null,
      paymentCondition: condition ? `${trim(condition.Code)} ${condition.Description}` : null,
      lines: lines.map((l) => ({ gl: `${l.glCode} ${l.glDescription}`, net: l.net, vat: l.charged ? `${l.vatPct}% verlegd` : `${l.vatPct}% = ${l.vat}` })),
      totals: { net, vat, gross },
      attachment,
      attachments,
      warnings,
      autoEligible: auto.eligible,
      autoBlockedBecause: auto.reasons,
      expiresInMinutes: DRAFT_TTL_MS / 60000,
    };
    const drafts = loadDrafts();
    drafts[draftId] = { division: a.division, payload, newSupplierName: newName || undefined, newSupplierDetails: details, uploadId: a.uploadId, extraUploadIds, autoEligible: auto.eligible, autoReasons: auto.reasons, preview, expiresAt: Date.now() + DRAFT_TTL_MS };
    saveDrafts(drafts);
    audit({ event: "prepare", by: a.by, division: a.division, draftId, supplier: supplier.Name, invoiceNumber: a.invoiceNumber, gross });
    return preview;
  }

  /** Boekt een eerder voorbereid concept. */
  async function commit({ draftId, division, auto, by }) {
    if (!config.allowWrite) throw new Error("Schrijven staat uit (ALLOW_WRITE).");
    const drafts = loadDrafts();
    const draft = drafts[draftId];
    if (!draft || draft.expiresAt < Date.now()) throw new Error("Voorbeeld niet gevonden of verlopen. Bereid de boeking opnieuw voor.");
    if (String(draft.division) !== String(division)) throw new Error(`Voorbeeld is voor administratie ${draft.division}, niet ${division}.`);
    if (auto && !draft.autoEligible) {
      throw new Error(`Niet geschikt voor automatisch boeken: ${draft.autoReasons.join("; ")}. Leg het voorbeeld aan de gebruiker voor.`);
    }
    // Volgorde naar Exact: eerst de crediteur (de rest verwijst ernaar), dan document en bijlagen, als laatste de boeking.
    if (draft.newSupplierName && !draft.payload.Supplier) {
      const d = draft.newSupplierDetails ?? {};
      audit({ event: "supplier-start", by, division, draftId, name: draft.newSupplierName, hasAddress: Boolean(d.AddressLine1 || d.Postcode || d.City), hasIban: Boolean(d.iban) });
      try {
        const supplier = await ensureSupplier(draft.newSupplierName, draft.newSupplierDetails, division);
        draft.payload.Supplier = supplier.id;
        draft.supplierCreated = supplier.created;
        draft.supplierNotes = supplier.notes;
        saveDrafts(drafts); // bij een nieuwe poging met dit voorbeeld niet nogmaals aanmaken
        audit({ event: "supplier-done", draftId, supplierId: supplier.id, created: supplier.created });
      } catch (err) {
        audit({ event: "supplier-failed", draftId, error: String(err.message).slice(0, 500) });
        throw err;
      }
    }

    const dup = await findDuplicate(draft.payload.Supplier, draft.payload.YourRef, division);
    if (dup) throw new Error(`Factuur ${draft.payload.YourRef} is inmiddels al geboekt (boekstuk ${dup.EntryNumber}).`);

    audit({ event: "commit-start", by, division, draftId, auto: !!auto, payload: draft.payload }); // faalt dit, dan wordt er niet geboekt
    let res;
    try {
      // Eerst de bijlagen, dan de boeking: zo ontstaat er nooit een boeking zonder bijlage.
      // Na elke stap bewaard, zodat een nieuwe poging niets dubbel uploadt.
      const uploadIds = [draft.uploadId, ...(draft.extraUploadIds ?? [])].filter(Boolean);
      if (uploadIds.length) {
        if (!draft.documentId) {
          draft.documentId = await createDocument(draft);
          draft.attached = [];
          saveDrafts(drafts);
        }
        draft.attached ??= [];
        for (const id of uploadIds) {
          if (draft.attached.includes(id)) continue;
          await attach(draft, id);
          draft.attached.push(id);
          saveDrafts(drafts);
        }
      }
      const body = draft.documentId ? { ...draft.payload, Document: draft.documentId } : draft.payload;
      res = await client.request("POST", "purchaseentry/PurchaseEntries", { body, division });
    } catch (err) {
      audit({ event: "commit-failed", draftId, error: String(err.message).slice(0, 500) });
      throw err;
    }
    delete drafts[draftId];
    saveDrafts(drafts);
    const created = res?.d ?? {};
    try {
      audit({ event: "commit-done", draftId, entryId: created.EntryID, entryNumber: created.EntryNumber });
    } catch {
      // De boeking is gelukt; een mislukte logregel mag dat niet verbergen.
    }
    return {
      booked: true,
      entryId: created.EntryID,
      entryNumber: created.EntryNumber,
      supplier: draft.preview.supplier,
      supplierCreated: Boolean(draft.supplierCreated),
      supplierReused: Boolean(draft.newSupplierName) && !draft.supplierCreated, // bestond al, bijvoorbeeld na een eerdere mislukte poging
      supplierNotes: draft.supplierNotes ?? [],
      totals: draft.preview.totals,
    };
  }

  return { get, getAll, history, prepare, commit, assertDivision };
}
function registerBookingTools(server, config, client, ctx = {}) {
  const { get, history, prepare, commit, assertDivision } = createBooking(config, client);

  // ------------------------- opzoektools (alleen lezen) -------------------------

  server.tool(
    "find_supplier",
    "Zoekt leveranciers (relaties met IsSupplier) in de actieve administratie op (deel van de) naam. Geeft o.a. de ID (GUID) die prepare_purchase_entry nodig heeft.",
    { name: z.string().min(2).describe("Deel van de naam van de leverancier.") },
    async ({ name }) => {
      try {
        const data = await get("crm/Accounts", {
          $filter: `IsSupplier eq true and substringof('${quote(name)}',Name) eq true`,
          $select: "ID,Code,Name,VATNumber,PurchaseVATCode,Email",
          $top: 20,
        });
        return ok(data.map((a) => ({ ...strip(a), Code: trim(a.Code) })));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.tool(
    "find_gl_account",
    "Zoekt grootboekrekeningen op code (alleen cijfers: begint met) of op (deel van de) omschrijving. Geeft de ID (GUID) die prepare_purchase_entry nodig heeft.",
    { query: z.string().min(1).describe("Rekeningnummer (bv. 4210) of deel van de omschrijving (bv. energie).") },
    async ({ query }) => {
      try {
        const filter = /^\d+$/.test(query)
          ? `startswith(Code,'${quote(query)}') eq true`
          : `substringof('${quote(query)}',Description) eq true`;
        const data = await get("financial/GLAccounts", {
          $filter: filter,
          $select: "ID,Code,Description,BalanceType,TypeDescription,VATCode",
          $orderby: "Code",
          $top: 30,
        });
        return ok(data.map((a) => ({ ...strip(a), Code: trim(a.Code) })));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.tool(
    "list_journals",
    "Toont de dagboeken van een bepaald type (standaard 22 = inkoop; 20 = verkoop, 12 = bank, 10 = kas).",
    { type: z.coerce.number().int().default(22).describe("Dagboektype.") },
    async ({ type }) => {
      try {
        const data = await get("financial/Journals", {
          $filter: `Type eq ${type}`,
          $select: "Code,Description,Type,Currency,IsBlocked",
        });
        return ok(data.map((j) => ({ ...strip(j), Code: trim(j.Code) })));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.tool(
    "list_vat_codes",
    "Toont de actieve BTW-codes met percentage.",
    {},
    async () => {
      try {
        const data = await get("vat/VATCodes", {
          $filter: "IsBlocked eq false",
          $select: "Code,Description,Percentage,Type,VATTransactionType",
        });
        return ok(data.map((v) => ({ ...strip(v), Code: trim(v.Code), Percentage: round2(v.Percentage * 100) })));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.tool(
    "suggest_purchase_booking",
    "Leidt uit de laatste 10 inkoopboekingen van een leverancier af hoe die gebruikelijk geboekt wordt: dagboek, grootboekrekeningen, BTW-code en typisch bedrag. Gebruik dit om een nieuwe factuur van een bekende leverancier te kopiëren.",
    { supplierId: z.string().describe("ID (GUID) van de leverancier, uit find_supplier.") },
    async ({ supplierId }) => {
      try {
        const { analysis, truncated } = await history(supplierId);
        return ok({ ...analysis, truncated });
      } catch (err) {
        return fail(err);
      }
    }
  );

  // ----------------------- voorbereiden en boeken -----------------------

  server.tool(
    "prepare_purchase_entry",
    "Bereidt een inkoopfactuur voor als boeking in Exact (er wordt NIETS geboekt). Controleert leverancier, dagboek, grootboekrekeningen, BTW-codes, dubbele factuurnummers en het factuurtotaal, en geeft een voorbeeld met een draftId. Toon het voorbeeld aan de gebruiker (administratie, leverancier, dagboek, bedragen) en boek pas met commit_purchase_entry nadat de gebruiker akkoord is. Bedragen zijn exclusief BTW. Geen creditnota's.",
    {
      division: z.coerce.number().int().positive().describe("Administratie waarin geboekt wordt; moet de actieve administratie zijn."),
      supplierId: z.string().describe("ID (GUID) van de leverancier, uit find_supplier."),
      journal: z.string().describe("Inkoopdagboek-code, uit list_journals."),
      invoiceDate: z.string().regex(DATE).describe("Factuurdatum, YYYY-MM-DD."),
      dueDate: z.string().regex(DATE).optional().describe("Vervaldatum, YYYY-MM-DD."),
      paymentCondition: z.string().max(20).optional().describe("Code van een betalingsconditie uit cashflow/PaymentConditions; zonder dueDate volgt de vervaldatum eruit."),
      invoiceNumber: z.string().min(1).describe("Factuurnummer van de leverancier (voor dubbelcontrole)."),
      description: z.string().optional().describe("Omschrijving van de boeking."),
      totalInclVat: z.coerce.number().refine((n) => n !== 0, "Totaal mag niet 0 zijn.").optional().describe("Factuurtotaal incl. BTW volgens de factuur, voor controle. Negatief bij een creditnota."),
      uploadId: z
        .string()
        .optional()
        .describe("Code van een via /upload aangeleverde factuur-PDF; die wordt bij het boeken als bijlage gekoppeld. Alleen invullen als de gebruiker (of de e-mailflow) deze code heeft gegeven."),
      lines: z
        .array(
          z.object({
            glAccountId: z.string().describe("ID (GUID) van de grootboekrekening, uit find_gl_account."),
            amountExclVat: z.coerce.number().refine((n) => n !== 0, "Bedrag mag niet 0 zijn.").describe("Netto bedrag; negatief bij een creditnota of kortingsregel."),
            vatCode: z.string().describe("BTW-code, uit list_vat_codes."),
            description: z.string().optional(),
          })
        )
        .min(1),
    },
    async (a) => {
      try {
        await assertDivision(a.division);
        return ok(await prepare({ ...a, by: ctx.user }));
      } catch (err) {
        return fail(err);
      }
    }
  );

  if (!config.allowWrite) return;

  server.tool(
    "commit_purchase_entry",
    "Boekt een eerder met prepare_purchase_entry voorbereide inkoopfactuur definitief in Exact. Alleen aanroepen nadat de gebruiker het voorbeeld heeft goedgekeurd. Met auto:true (zonder gebruiker, bv. bij een binnengekomen e-mail) weigert de server tenzij de factuur aantoonbaar routinematig is (autoEligible in het voorbeeld); leg anders het voorbeeld aan de gebruiker voor.",
    {
      draftId: z.string().describe("draftId uit prepare_purchase_entry."),
      division: z.coerce.number().int().positive().describe("Moet de actieve administratie zijn en gelijk aan die van het voorbeeld."),
      auto: z.boolean().optional().describe("true = geen menselijke goedkeuring (alleen toegestaan bij autoEligible)."),
    },
    async ({ draftId, division, auto }) => {
      try {
        await assertDivision(division);
        return ok(await commit({ draftId, division, auto, by: ctx.user }));
      } catch (err) {
        return fail(err);
      }
    }
  );
}
module.exports = { rows, normalizeName, validIban, dueDateFor, createBooking, registerBookingTools, analyzeHistory, autoEligibility, signature, vatAmount };
