import { spawn } from "node:child_process";
import { assessScope } from "./scope.mjs";
import { cleanText, searchable } from "./model.mjs";
import { extractBudget } from "./assessment.mjs";
import { opportunityState } from "./lifecycle.mjs";
import { PROJECT } from "./config.mjs";
import { REVIEW_VERSION } from "./document-review.mjs";

const REVIEW_CONCURRENCY = 4;
const ADMIN = /cestne prohlasen|kryci list|osobni udaj|obchodni rejstrik|podpisove pravo|elektronick[a-z]* podpis|bankovni spojeni|zadavatel si vyhrazuje|je opravnen predlozit|rovnocenny doklad|referencni.{0,20}prostredi|nen-ref\.nipez/i;
const PRICE = /(?:cen|hodnot).{0,90}\d[\d\s.,]*\s*(?:kc|eur|milion|mil\.)/i;
const QUALIFICATION = /(?:minimalne|alespon|nejmene|pozadovan|prokaz).{0,100}(?:referenc|vyznamn.{0,18}zakazk|vyznamn.{0,18}sluz|obrat|kvalifikac)|seznam (?:vyznamn\w* sluz|vyznamn\w* zakaz|referenc)|(?:referenc|vyznamn\w* sluz|obrat).{0,100}(?:[0-9]|alespon|nejmene|minimalne)/;
const EVALUATION = /(?:hodnotic.{0,20}kriter|vah.{0,20}kriter|hodnocen\w* nabid|ekonomick\w* vyhodnost).{0,150}(?:\d{1,3}\s*%|nejnizsi|nabidkov\w* cen)|(?:nabidkov\w* cen|kvalita).{0,60}\d{1,3}\s*%|nejnizsi nabidkov\w* cen/;
const SUBMISSION = /(?:nabidk\w*|zadost\w* o ucast).{0,75}(?:podat|predloz|elektronick\w* nastroj)|soucasti nabidk|nabidka (?:bude )?obsahuje/;
const DELIVERY = /(?:dodavatel|uchazec) (?:se zavazuje|zajisti|zpracuje|doda|prevezme)|(?:rozsah plneni|doba plneni|termin realizace|misto plneni|pozadovan\w* vystup)|\b\d+\s*(?:ks|kusu|mesicu|vydani|videi|reportazi|akci|konferenci)\b/;
const CONDITION = /(?:nepripoust\w*|nelze podat|povinn\w* prohlidk|dilci nabidk|zavazn\w* vzor\w*|nutn\w* soucinnost|minimaln\w* rozsah)/;
const LIMITS = { scope: 2, delivery: 2, qualification: 2, evaluation: 2, submission: 1, condition: 1, price: 1 };

function tenderPassages(text) {
  return text.replace(/\f/g, "\n\n")
    .split(/\n\s*\n|\n(?=\s*(?:[a-z]\)|\d+(?:\.\d+)+\.?\s|[•–-] )\s*)|(?<=[.!?])\s+(?=[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ])/u)
    .flatMap((block) => {
      const cleaned = cleanText(block);
      if (cleaned.length <= 1100) return [cleaned];
      // The next window overlaps so a numbered list or criterion crossing a boundary stays searchable.
      const words = cleaned.split(" ");
      const windows = [];
      for (let i = 0; i < words.length; i += 110) windows.push(words.slice(i, i + 145).join(" "));
      return windows;
    });
}

export function isCurrentReviewCandidate(tender, now, historyDays = PROJECT.historyDays, openNoDeadlineDays = PROJECT.openNoDeadlineDays) {
  return opportunityState(tender, now, { ...PROJECT, historyDays, openNoDeadlineDays })[0] === "current";
}

export function buildExtractiveNote(tender, extracted, now = new Date()) {
  const choices = [];
  for (const document of extracted) {
    if (!document.text) continue;
    const paragraphs = tenderPassages(document.text);
    for (const paragraph of paragraphs) {
      const text = cleanText(paragraph).replace(/^\d+(?:\.\d+)*\s+/, "");
      if (text.length < 35 || text.length > 1500) continue;
      const plain = searchable(text);
      if (/zadavaci dokumentace.{0,60}ve smyslu|sidlo:.{0,150}ico|nazev verejne zakazky:.*systemove cislo/.test(plain)) continue;
      const letters = text.replace(/[^A-Za-zÁ-Žá-ž]/gu, "");
      if (letters.length > 40 && letters === letters.toLocaleUpperCase("cs")) continue;
      const scope = assessScope({ title: "", summary: text });
      const service = scope.contentAreas.length > 0;
      const subject = /predmet.{0,35}(zakazk|plneni)|plnenim.{0,25}zakazk/.test(plain);
      const kind = EVALUATION.test(plain) ? "evaluation" : QUALIFICATION.test(plain) ? "qualification" :
        PRICE.test(plain) ? "price" : CONDITION.test(plain) ? "condition" : SUBMISSION.test(plain) ? "submission" :
        DELIVERY.test(plain) ? "delivery" : service ? "scope" : null;
      if (!kind || ADMIN.test(plain) && ["scope", "price", "delivery"].includes(kind)) continue;
      const specific = /\d|nejnizsi nabidkov/.test(plain);
      const score = (subject ? 20 : 0) + (specific ? 10 : 0) + (service ? 8 : 0) +
        (text.length < 480 ? 8 : 0);
      choices.push({ text, url: document.url, score, kind });
    }
  }
  choices.sort((a, b) => b.score - a.score);
  const selected = [];
  const seen = new Set();
  const counts = new Map();
  for (const choice of choices) {
    const key = searchable(choice.text).slice(0, 100);
    if (seen.has(key) || (counts.get(choice.kind) || 0) >= LIMITS[choice.kind]) continue;
    seen.add(key);
    counts.set(choice.kind, (counts.get(choice.kind) || 0) + 1);
    selected.push(choice);
  }
  if (!selected.length) return null;
  const subject = selected.find((choice) => choice.kind === "scope");
  const budget = extractBudget(extracted);
  return {
    reviewedAt: now.toISOString(),
    documentSnapshot: extracted.filter((item) => item.text).map((item) => item.url).sort(),
    method: "automatic-extraction",
    reviewVersion: REVIEW_VERSION,
    summary: subject?.text || tender.summary,
    facts: selected.map(({ text, url, kind }) => ({ text, url, kind })),
    ...(budget || {}),
  };
}

function isPermanentDocumentError(message) {
  return /starý DOC\/RTF|nemá dost strojově|nepodporovaný formát|velikostní limit|HTTP Error (401|403|404|410)\b/i.test(message || "");
}

function extractDocuments(tender) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["scripts/extract-documents.py"], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks = [];
    const errors = [];
    let bytes = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 5_000_000) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => errors.push(chunk));
    child.stdin.on("error", reject);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(Buffer.concat(errors).toString("utf8").slice(0, 300) || `Extraktor skončil kódem ${code}`));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new Error("Extraktor nevrátil platná data.")); }
    });
    child.stdin.end(JSON.stringify(tender));
  });
}

export async function reviewPendingDocuments(pending, candidates, now = new Date(), { extract = extractDocuments } = {}) {
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const results = [];
  const notes = {};
  async function review(item) {
    try {
      const extracted = await extract(item);
      const candidate = byId.get(item.id);
      const documents = extracted.documents || [];
      const note = buildExtractiveNote(candidate, documents, now);
      const failed = documents.filter((document) => !document.text);
      const warnings = failed.map((document) => `${document.name || document.url}: ${document.error || "Nelze přečíst"}`);
      const truncated = documents.filter((document) => document.truncated);
      warnings.push(...truncated.map((document) => `${document.name}: přečtena jen část textu kvůli délce.`));
      const coverage = { read: documents.length - failed.length, selected: item.documents.length,
        found: candidate.documents?.length || item.documents.length, truncated: truncated.length };
      const complete = failed.length === 0 && truncated.length === 0;
      const permanent = failed.length > 0
        ? failed.every((d) => isPermanentDocumentError(d.error)) : Boolean(truncated.length || !note);
      if (note || coverage.read) {
        notes[item.id] = { ...(note || { reviewedAt: now.toISOString(), method: "automatic-extraction",
          reviewVersion: REVIEW_VERSION, facts: [], summary: candidate.summary }),
          documentSnapshot: item.documents.map((d) => d.url).sort(), complete, warnings, coverage };
      }
      const error = warnings.join("; ").slice(0, 350) ||
        (note ? null : "Čitelné podklady nedokládají další rozhodující údaje.");
      results.push({ id: item.id, status: !note ? failed.length ? "failed" : "insufficient" :
        complete ? "reviewed" : "partial", facts: note?.facts.length || 0, error, permanent });
    } catch (error) {
      results.push({ id: item.id, status: "failed", error: String(error.message || error).slice(0, 350) });
    }
  }
  for (let i = 0; i < pending.length; i += REVIEW_CONCURRENCY) {
    await Promise.all(pending.slice(i, i + REVIEW_CONCURRENCY).map(review));
  }
  return { notes, results };
}
