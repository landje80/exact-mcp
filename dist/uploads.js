// Tijdelijke opslag van factuur-PDF's tot ze bij een boeking in Exact hangen.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const MAX_BYTES = 10 * 1024 * 1024;
const TTL_MS = 24 * 60 * 60 * 1000;
const UPLOAD_ID = /^[0-9a-f]{16}$/;

const uploadDir = (config) => path.join(path.dirname(config.tokenStorePath), "uploads");

// Herken het type aan de eerste bytes, niet aan wat de afzender beweert.
function mediaType(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (buffer.subarray(0, 5).toString() === "%PDF-") return "application/pdf";
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (buffer.subarray(0, 4).toString() === "RIFF" && buffer.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

function saveUpload(config, buffer, fileName) {
  const type = mediaType(buffer);
  if (!type) throw new Error("Dit is geen PDF- of afbeeldingsbestand (JPG, PNG, WebP).");
  const dir = uploadDir(config);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (Date.now() - fs.statSync(p).mtimeMs > TTL_MS) fs.unlinkSync(p);
  }
  const uploadId = crypto.randomBytes(8).toString("hex");
  const name = path.basename(String(fileName || "bon")).replace(/[^\w.\- ()]/g, "_").slice(-100);
  fs.writeFileSync(path.join(dir, `${uploadId}.pdf`), buffer, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, `${uploadId}.json`), JSON.stringify({ fileName: name, mediaType: type }), { mode: 0o600 });
  return { uploadId, fileName: name, bytes: buffer.length };
}

function readUpload(config, uploadId) {
  if (!UPLOAD_ID.test(uploadId)) throw new Error(`Ongeldig uploadId: ${uploadId}`);
  const dir = uploadDir(config);
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, `${uploadId}.json`), "utf-8"));
    return { fileName: meta.fileName, mediaType: meta.mediaType || "application/pdf", content: fs.readFileSync(path.join(dir, `${uploadId}.pdf`)) };
  } catch {
    throw new Error(`Upload ${uploadId} niet gevonden of verlopen (24 uur). Upload de PDF opnieuw.`);
  }
}

// Eenvoudige uploadpagina; de API-key gaat als header mee, niet in de URL.
const UPLOAD_PAGE = `<!doctype html>
<html lang="nl">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Factuur-PDF uploaden</title>
<body style="font-family:system-ui;max-width:32rem;margin:2rem auto;padding:0 1rem">
<h1>Factuur-PDF uploaden</h1>
<form id="f">
  <p><label>API-key<br><input type="password" id="k" required autocomplete="current-password" style="width:100%"></label></p>
  <p><label>PDF (max 10 MB)<br><input type="file" id="p" accept="application/pdf" required></label></p>
  <button>Uploaden</button>
</form>
<p id="r" role="status"></p>
<script>
const $ = (id) => document.getElementById(id);
$("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const file = $("p").files[0];
  $("r").textContent = "Bezig...";
  try {
    const res = await fetch("/upload?name=" + encodeURIComponent(file.name), {
      method: "POST",
      headers: { "X-API-Key": $("k").value, "Content-Type": "application/pdf" },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    $("r").textContent = res.ok
      ? "Gelukt. uploadId: " + data.uploadId + " (24 uur geldig). Geef dit aan de agent."
      : "Mislukt (" + res.status + "): " + (data.error || "onbekende fout");
  } catch (err) {
    $("r").textContent = "Mislukt: " + err.message;
  }
});
</script>
</body>
</html>`;

module.exports = { saveUpload, readUpload, MAX_BYTES, UPLOAD_PAGE };
