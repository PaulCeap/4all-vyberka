import { createHash } from "node:crypto";
import { reviewSnapshot } from "./document-review.mjs";
import { scoreTender } from "./scoring.mjs";
import { normalizeTender } from "./model.mjs";
import { opportunityState, radarIsStale, retainHistory, DAY, RADAR_DAYS } from "./lifecycle.mjs";

export const PROCESSING_VERSION = "2026-12-02-1";
const timestamp = (now) => now.toISOString();
const later = (now, hours) => new Date(now.valueOf() + hours * 3600_000).toISOString();
const key = (row) => row.id || `${row.source}:${row.sourceId}`;
const signature = (row) => createHash("sha256").update(JSON.stringify([
  PROCESSING_VERSION, row.title, row.summary, row.deadline, reviewSnapshot(row.documents),
])).digest("hex");

export function canRecoverQueuedOriginal(item) {
  // The queue recovery path reconstructs a NEN detail URL and calls its reader.
  return item.source === "nen" || String(item.id || "").startsWith("nen:");
}

export function dueReviews(pending, candidates, previous = {}, now = new Date()) {
  const old = new Map((previous.tenders || []).map((row) => [row.id, row]));
  const byId = new Map(candidates.map((row) => [row.id, row]));
  return pending.filter((item) => {
    const saved = old.get(item.id);
    if (!saved || saved.signature !== signature(byId.get(item.id) || item)) return true;
    return saved.status !== "needs-review" && (!saved.nextAttemptAt || new Date(saved.nextAttemptAt) <= now);
  }).sort((a, b) => String(old.get(a.id)?.lastAttemptAt || "").localeCompare(String(old.get(b.id)?.lastAttemptAt || "")) || a.id.localeCompare(b.id));
}

export function buildReviewState({ candidates, remaining, results, sourceErrors = [], previous = {}, now }) {
  const old = new Map((previous.tenders || []).map((row) => [row.id, row]));
  const current = new Map(candidates.map((row) => [row.id, row]));
  const outstanding = new Map(remaining.map((row) => [row.id, row]));
  const attempted = new Map(results.map((row) => [row.id, row]));
  const errors = new Map(sourceErrors.map((row) => [row.id, row]));
  const entries = [];
  for (const id of new Set([...old.keys(), ...current.keys(), ...errors.keys()])) {
    const saved = old.get(id) || {};
    const candidate = current.get(id) || { ...saved, ...errors.get(id) };
    const result = attempted.get(id);
    const sourceError = errors.get(id);
    const sig = signature(candidate);
    const same = saved.signature === sig;
    let attempts = same ? saved.attempts || 0 : 0;
    let status = "reviewed", error = null, nextAttemptAt = null;
    let lastAttemptAt = same ? saved.lastAttemptAt || null : null;
    if (!current.has(id) && !sourceError) {
      [status, error] = candidate.source ? opportunityState(candidate, now) : ["inactive", null];
      if (status === "current") [status, error] = ["inactive", "Zdroj zakázku v aktuálním sběru nepotvrdil."];
    } else if (outstanding.has(id) || sourceError || result?.permanent) {
      if (result || sourceError) {
        attempts += 1;
        lastAttemptAt = timestamp(now);
      }
      error = [result?.error, sourceError?.error].filter(Boolean).join("; ") ||
        (same ? saved.error : null) || "Rozsah dostupných podkladů je omezený.";
      status = result?.permanent || attempts >= 3 || same && saved.status === "needs-review" ? "needs-review" : "retry";
      if (status === "retry") nextAttemptAt = !result && !sourceError && same
        ? saved.nextAttemptAt : later(now, Math.min(24, 2 ** attempts));
    } else if (!reviewSnapshot(candidate.documents).length && !candidate.factsReviewedAt) {
      status = "needs-review";
      error = "Posouzeno podle oznámení. Čitelné přílohy ve zdroji nejsou dostupné.";
      attempts = 0;
      lastAttemptAt = null;
    }
    const archived = ["expired", "inactive"].includes(status);
    const deadline = new Date(candidate.deadline || 0);
    const lastKnown = candidate.lastSeenAt || candidate.firstQueuedAt || saved.updatedAt || timestamp(now);
    const archivedAt = archived ? saved.archivedAt ||
      (deadline.valueOf() > 0 && deadline <= now ? deadline.toISOString() : lastKnown) : null;
    if (archived && !retainHistory(archivedAt, now)) continue;
    entries.push({ ...candidate, id, signature: sig, status, error, attempts, archivedAt,
      firstQueuedAt: saved.firstQueuedAt || timestamp(now), lastAttemptAt, nextAttemptAt,
      updatedAt: timestamp(now), documents: candidate.documents || outstanding.get(id)?.documents || [] });

  }
  const counts = Object.fromEntries(["pending", "retry", "needs-review", "reviewed", "expired", "inactive"].map((s) => [s, entries.filter((item) => item.status === s).length]));
  return { updatedAt: timestamp(now), counts, reviewedCount: results.filter((r) => r.status === "reviewed").length,
    pendingCount: counts.pending + counts.retry, attentionCount: counts["needs-review"],
    failedCount: entries.filter((item) => item.attempts > 0 && ["retry", "needs-review"].includes(item.status)).length,
    sourceErrors: [...errors.values()], tenders: entries };
}

export function classifyLead(lead, now) {
  if (lead.originStatus === "resolved") return { ...lead, processingStatus: "resolved", processingReason: "Spojeno s ověřeným originálem." };
  if (radarIsStale(lead, now)) return { ...lead, processingStatus: "expired",
    processingReason: "Lhůta uplynula nebo je tip bez doložené lhůty starší než 7 dní." };
  let score = 0;
  try { score = scoreTender(normalizeTender(lead, now), now, { preliminary: true }).score; } catch { /* invalid tip */ }
  if (score < 42) return { ...lead, preliminaryScore: score, processingStatus: "rejected", processingReason: "Předběžný popis nedokládá službu 4ALL. Znovu se posoudí při změně zdroje nebo pravidel." };
  if (lead.opportunityType === "commercial-demand") return { ...lead, preliminaryScore: score,
    processingStatus: "needs-verification", processingReason: "Komerční poptávka: doplnit ověřeného zadavatele a původní zadání; agregátor je pouze tip." };
  if ((lead.originCheckAttempts || 0) >= 3) return { ...lead, preliminaryScore: score,
    processingStatus: "needs-verification", processingReason: "Originál se nepodařilo jednoznačně ověřit po opakovaných pokusech. Vyžaduje kontrolu zdroje." };
  return { ...lead, preliminaryScore: score, processingStatus: "pending", processingReason: "Čeká na dohledání oficiálního zadání." };
}

export function radarDataset(leads, previous, now) {
  const all = new Map((previous.leads || []).map((row) => [key(row), row]));
  for (const row of leads) all.set(key(row), row);
  const classified = [...all.values()].flatMap((lead) => {
    const classified = classifyLead(lead, now);
    const base = new Date(lead.publishedAt || lead.firstSeenAt || 0);
    const deadline = new Date(lead.deadline || 0);
    const archiveDate = classified.processingStatus === "expired" && deadline > new Date(0) && deadline <= now
      ? deadline : classified.processingStatus === "expired" && Number.isFinite(base.valueOf())
        ? new Date(base.valueOf() + RADAR_DAYS * DAY) : base;
    if (classified.processingStatus !== "pending" && !retainHistory(archiveDate, now)) return [];
    return [{ ...classified, archivedAt: Number.isFinite(archiveDate.valueOf()) ? archiveDate.toISOString() : null }];
  });
  const counts = Object.fromEntries(["pending", "resolved", "rejected", "expired", "needs-verification"].map((s) => [s, classified.filter((item) => item.processingStatus === s).length]));
  return { updatedAt: timestamp(now), counts, leads: classified };
}

export function processingOverview(review, radar, sources, published, now, evaluated = [], previousHistory = []) {
  const active = new Set(published.map((row) => row.id));
  const assessed = new Map(evaluated.map((row) => [row.id, row]));
  const archive = new Map(previousHistory.filter((row) => row.id && !active.has(row.id) && retainHistory(row.archivedAt || row.deadline, now))
    .reverse().map((row) => [row.id, row]));
  for (const row of review.tenders) {
    if (active.has(row.id)) continue;
    const candidate = assessed.get(row.id);
    const [life, reason] = opportunityState(row, now);
    const archivedAt = row.archivedAt || previousHistory.find((old) => old.id === row.id)?.archivedAt ||
      row.firstQueuedAt || timestamp(now);
    if (!retainHistory(archivedAt, now)) continue;
    archive.set(row.id, {
      id: row.id, title: row.title, url: row.url, deadline: row.deadline, archivedAt,
      status: life !== "current" ? life : candidate?.relevance.score < 42 ? "rejected" : "limited",
      reason: life !== "current" ? reason : candidate?.relevance.reasons[0] || row.error ||
        "Z dostupných podkladů se nepodařilo ověřit aktuální příležitost.",
    });
  }
  for (const row of radar.leads) {
    if (!retainHistory(row.archivedAt, now)) continue;
    archive.set(key(row), {
      id: key(row), title: row.title, url: row.url, deadline: row.deadline, archivedAt: row.archivedAt,
      status: row.processingStatus === "pending" || row.processingStatus === "needs-verification"
        ? "unverified" : row.processingStatus,
      reason: row.processingStatus === "pending" ? "Původní zadání se zatím nepodařilo ověřit." : row.processingReason,
    });
  }
  for (const source of sources) for (const entry of source.retryQueue || []) {
    const id = `${source.id}:${entry.code}`;
    if (active.has(id)) continue;
    archive.set(id, { id, title: entry.title, url: entry.url, status: "unverified",
      archivedAt: entry.firstFailedAt || timestamp(now),
      reason: `Zdroj neposkytl detail (${entry.attempts} pokusů). ${entry.error}` });
  }
  return { updatedAt: timestamp(now),
    status: sources.some((source) => !source.ok || source.warnings?.length || source.retryQueue?.length) ? "attention" : "ok",
    reviews: review.counts || {}, radar: radar.counts || {},
    sources: sources.filter((s) => !s.ok || s.warnings?.length).map((s) => ({ id: s.id,
      error: s.error || `${s.warnings.length} dotazů nebo detailů se nepodařilo načíst; ostatní výsledky byly zpracovány.` })),
    items: [],
    history: [...archive.values()].sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt))),
  };
}
