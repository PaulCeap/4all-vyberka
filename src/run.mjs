import { mkdir, readFile, writeFile } from "node:fs/promises";
import { buildDataset } from "./dataset.mjs";
import { pendingDocumentReviews } from "./document-review.mjs";
import { isCurrentReviewCandidate, reviewPendingDocuments } from "./automatic-review.mjs";
import { attachEzakazkyDocuments, attachNenDocuments, findOriginalRows, preferPrimaryProfiles, refreshSavedNenProfiles, refreshSavedProfiles, fetchOriginalDetail } from "./origin-discovery.mjs";
import { isAggregatorSource, resolveAggregatorLeads } from "./origin-resolver.mjs";
import { fetchManual } from "./sources/manual.mjs";
import { fetchNen, fetchNenDetail } from "./sources/nen.mjs";
import { fetchPoptavky } from "./sources/poptavky.mjs";
import { fetchPoptavej } from "./sources/poptavej.mjs";
import { fetchMediaSignals } from "./sources/media-signals.mjs";
import { fetchEzakWatchlist } from "./sources/ezak-watchlist.mjs";
import { fetchEzakazkyDetail } from "./sources/e-zakazky.mjs";
import { fetchTed, fetchTedNotice } from "./sources/ted.mjs";
import { fetchTenderArena } from "./sources/tenderarena.mjs";
import { fetchProebiz, fetchProebizDetail } from "./sources/proebiz.mjs";
import { fetchZakazkyGov } from "./sources/zakazky-gov.mjs";
import { attachVerifiedNotes, currentNotes } from "./verified-notes.mjs";
import { publicDataset } from "./publication.mjs";
import { normalizeTender } from "./model.mjs";
import { scoreTender } from "./scoring.mjs";
import { assessScope } from "./scope.mjs";
import { PROJECT } from "./config.mjs";
import { opportunityState, radarIsStale, retainHistory, DAY } from "./lifecycle.mjs";
import { removeRefreshedNenRetries } from "./nen-retries.mjs";
import { PROCESSING_VERSION, canRecoverQueuedOriginal, dueReviews, buildReviewState, classifyLead, radarDataset, processingOverview } from "./processing-state.mjs";

const OUTPUT = "public/data/tenders.json";
const STATE = "data/tender-state.json";
const RADAR_STATE = "data/radar-leads.json";
const REVIEW_QUEUE = "data/review-queue.json";
const AUTOMATIC_NOTES = "data/automatic-notes.json";
const FIXTURES = "data/fixtures/incoming.json";
const now = process.env.AGENT_NOW ? new Date(process.env.AGENT_NOW) : new Date();
const fixturesMode = process.argv.includes("--fixtures");

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function runCollectors(collectors) {
  const settled = await Promise.allSettled(collectors.map(([, run]) => run()));
  return {
    settled,
    sources: settled.map((result, index) => ({
      id: collectors[index][0],
      ok: result.status === "fulfilled",
      count: result.status === "fulfilled" ? result.value.length : 0,
      error: result.status === "rejected" ? result.reason.message : undefined,
      warnings: result.status === "fulfilled" ? result.value.warnings || [] : [],
      ...(result.status === "fulfilled" && result.value.retryQueue
        ? { retryQueue: result.value.retryQueue } : {}),
    })),
    rows: settled.flatMap((result) => result.status === "fulfilled" ? result.value : []),
  };
}

async function collect(previous = { tenders: [] }, previousRadar = { leads: [] }, previousReview = { tenders: [] }) {
  if (fixturesMode) {
    return { rows: await loadJson(FIXTURES, []), sources: [{ id: "fixtures", ok: true }], pendingLeads: [] };
  }
  const officialCollectors = [
    ["zakazky-gov", () => fetchZakazkyGov()],
    ["tenderarena", () => fetchTenderArena()],
    ["nen", () => fetchNen({ previousSource: previous.sources?.find((source) => source.id === "nen") || {}, now })],
    ["ted", () => fetchTed({ now })],
    ["ezak-watchlist", () => fetchEzakWatchlist()],
    ["proebiz", () => fetchProebiz({ now })],
  ];
  const supportingCollectors = [
    ["media-signals", () => fetchMediaSignals()],
    ["manual", () => fetchManual()],
  ];
  const radarCollectors = [
    ["poptavky", () => fetchPoptavky()],
    ["poptavej", () => fetchPoptavej()],
  ];

  const [official, supporting, radar] = await Promise.all([
    runCollectors(officialCollectors),
    runCollectors(supportingCollectors),
    runCollectors(radarCollectors),
  ]);
  const sources = [...official.sources, ...supporting.sources, ...radar.sources];
  console.log(`Sběr zdrojů dokončen: ${sources.map((s) => `${s.id} ${s.count}`).join(", ")}.`);
  if (!official.rows.some(Boolean)) {
    throw new Error(`Oficiální zdroje nevrátily žádnou zakázku: ${official.sources.map((source) => `${source.id}: ${source.error || `${source.count} položek`}`).join("; ")}`);
  }
  const currentOfficial = official.rows.filter(Boolean);
  const currentIds = new Set(currentOfficial.map((row) => `${row.source}:${row.sourceId}`));
  const savedSecondary = previous.tenders.filter((row) =>
    ["ted", "zakazky-gov"].includes(row.source) && !currentIds.has(row.id));
  const refreshedSecondary = [];
  for (const old of savedSecondary) {
    if (old.source !== "ted") { refreshedSecondary.push(old); continue; }
    let fresh = null;
    try { fresh = await fetchTedNotice(old.sourceId); }
    catch { /* starší oznámení lze stále dohledávat podle uložených údajů */ }
    refreshedSecondary.push(fresh ? {
      ...old, ...fresh, firstSeenAt: old.firstSeenAt,
      discoverySource: old.discoverySource, discoveryUrl: old.discoveryUrl,
      originStatus: old.originStatus, originConfidence: old.originConfidence,
    } : old);
  }
  const savedNen = previous.tenders.filter((row) => row.source === "nen" && !currentIds.has(row.id));
  const refreshedNen = await refreshSavedNenProfiles(savedNen);
  const nenSource = sources.find((source) => source.id === "nen");
  if (nenSource?.retryQueue) Object.assign(nenSource, removeRefreshedNenRetries(nenSource, refreshedNen));
  const queueOnly = (previousReview.tenders || []).filter((item) => {
    if (currentIds.has(item.id) || previous.tenders.some((row) => row.id === item.id)) return false;
    if (item.source) return opportunityState(item, now)[0] === "current";
    return now - new Date(item.firstQueuedAt || 0) <= 7 * DAY;
  });
  // Keep official Zakázky GOV summaries visible while their supporting documents
  // await editorial review. Their portal URLs are not NEN detail URLs.
  const carriedGov = queueOnly.filter((item) => item.source === "zakazky-gov" && item.url);
  const recoveryItems = queueOnly.filter((item) => {
    if ((item.attempts || 0) >= 3) return false;
    // Only NEN has a detail reader for records that exist solely in the review queue.
    // Trying the GOV portal with that reader creates a false failure every day.
    if (!canRecoverQueuedOriginal(item)) return false;
    const year = Number(item.id?.match(/^nen:N\d+\/(\d{2})\//)?.[1]);
    return item.url || year >= now.getUTCFullYear() % 100;
  }).sort((a, b) => String(a.lastAttemptAt || "").localeCompare(String(b.lastAttemptAt || ""))).slice(0, 20);
  const recoveredReviews = await Promise.allSettled(recoveryItems.map((item) => {
    const url = item.url || `https://nen.nipez.cz/verejne-zakazky/detail-zakazky/${item.id.slice(4).replaceAll("/", "-")}`;
    return fetchOriginalDetail(url);
  }));
  const reviewSourceErrors = [];
  const recoveredNen = recoveredReviews.flatMap((result, index) => {
    const old = recoveryItems[index];
    if (result.status === "fulfilled" && result.value) return [{ ...result.value, firstSeenAt: old.firstSeenAt }];
    reviewSourceErrors.push({ id: old.id, title: old.title,
      error: result.status === "rejected" ? result.reason.message : "Původní detail se nenačetl." });
    return old.source && old.url ? [old] : [];
  });
  const savedProfiles = previous.tenders.filter((row) => row.source === "official-profile" &&
    /e-zakazky\.cz\/profil-zadavatele\//i.test(row.url || "") && !currentIds.has(row.id));
  const refreshedProfiles = await refreshSavedProfiles(savedProfiles, { fetchDetail: fetchEzakazkyDetail });
  const savedProebiz = previous.tenders.filter((row) => row.source === "proebiz" && !currentIds.has(row.id));
  const refreshedProebiz = await refreshSavedProfiles(savedProebiz, { fetchDetail: fetchProebizDetail });
  const primary = await preferPrimaryProfiles([...refreshedProfiles, ...refreshedProebiz, ...refreshedNen, ...recoveredNen, ...carriedGov, ...refreshedSecondary, ...currentOfficial], {
    previousTenders: previous.tenders, now,
  });

  const previousUnresolved = [
    ...previousRadar.leads.filter((lead) => lead.originStatus !== "resolved"),
    ...previous.tenders.filter((tender) => isAggregatorSource(tender.source) && tender.originStatus !== "resolved"),
  ].filter((lead) => !radarIsStale(lead, now));
  const leadMap = new Map();
  for (const lead of previousUnresolved) leadMap.set(`${lead.source}:${lead.sourceId}`, lead);
  const radarById = new Map(previousRadar.leads.map((lead) => [`${lead.source}:${lead.sourceId}`, lead]));
  for (const lead of radar.rows.filter(Boolean)) {
    // Without a source date, repeatedly discovered aggregator items cannot be aged safely.
    if (!lead.publishedAt && !lead.deadline) continue;
    const key = `${lead.source}:${lead.sourceId}`;
    const old = radarById.get(key) || leadMap.get(key);
    const unchanged = old && old.processingVersion === PROCESSING_VERSION &&
      old.title === lead.title && old.summary === lead.summary && old.deadline === lead.deadline;
    leadMap.set(key, {
      ...lead,
      processingVersion: PROCESSING_VERSION,
      firstSeenAt: old?.firstSeenAt || now.toISOString(),
      lastSeenAt: now.toISOString(),
      lastOriginCheckAt: old?.lastOriginCheckAt || null,
      originCheckAttempts: unchanged ? old.originCheckAttempts || 0 : 0,
    });
  }
  const leads = [...leadMap.values()];
  for (const lead of leads) if (lead.processingVersion !== PROCESSING_VERSION) {
    lead.originCheckAttempts = 0;
    lead.processingVersion = PROCESSING_VERSION;
  }
  const firstPass = resolveAggregatorLeads(leads, primary.rows);
  const unmatched = firstPass.rows.filter((row) => row.originStatus === "unresolved" && classifyLead(row, now).processingStatus === "pending");
  const checkedIds = new Set();
  const originalRows = await findOriginalRows(unmatched, primary.rows, {
    now, onChecked: (lead) => checkedIds.add(`${lead.source}:${lead.sourceId}`),
  });
  const previousDocuments = new Map([...previous.tenders, ...(previousReview.tenders || [])]
    .filter((row) => row.documents?.length).map((row) => [row.id, row.documents]));
  const nenDocumentsRows = await attachNenDocuments([...primary.rows, ...originalRows], { now, previousDocuments });
  const documentsRows = await attachEzakazkyDocuments(nenDocumentsRows, { now, previousDocuments });
  const officialRows = attachVerifiedNotes(documentsRows, await loadJson("data/verified-notes.json", {}));
  const resolution = resolveAggregatorLeads(leads, officialRows);
  const aggregatorSource = sources.find((source) => source.id === "poptavky");
  if (aggregatorSource) aggregatorSource.resolved = resolution.rows.filter((row) => row.discoverySource === "poptavky" && row.originStatus === "resolved").length;
  const poptavejSource = sources.find((source) => source.id === "poptavej");
  if (poptavejSource) poptavejSource.resolved = resolution.rows.filter((row) => row.discoverySource === "poptavej" && row.originStatus === "resolved").length;

  const pendingLeads = leads.map((lead, index) => resolution.rows[index]?.originStatus === "resolved"
    ? { ...lead, originStatus: "resolved", resolvedId: `${resolution.rows[index].source}:${resolution.rows[index].sourceId}` } : lead)
    .map((row) => checkedIds.has(`${row.source}:${row.sourceId}`) ? {
      ...row, lastOriginCheckAt: now.toISOString(),
      originCheckAttempts: (row.originCheckAttempts || 0) + 1,
    } : row);
  for (const source of sources.filter((item) => isAggregatorSource(item.id))) {
    source.pending = pendingLeads.filter((lead) => lead.source === source.id && classifyLead(lead, now).processingStatus === "pending").length;
  }
  return {
    rows: [...officialRows, ...supporting.rows,
      ...resolution.rows.filter((row) => row.originStatus === "resolved")],
    sources,
    pendingLeads,
    supersededIds: primary.supersededIds,
    reviewSourceErrors,
  };
}

const loadedPrevious = await loadJson(STATE, await loadJson(OUTPUT, { schemaVersion: 1, tenders: [] }));
const demoIds = new Set(["zakazky-gov:RVZ-DEMO-001", "manual:DEMO-002", "manual:DEMO-003"]);
const previous = fixturesMode
  ? { ...loadedPrevious, tenders: [] }
  : { ...loadedPrevious, tenders: loadedPrevious.tenders.filter((tender) => !demoIds.has(tender.id)) };
const previousRadar = fixturesMode ? { leads: [] } : await loadJson(RADAR_STATE, { leads: [] });
const previousReview = fixturesMode ? { tenders: [] } : await loadJson(REVIEW_QUEUE, { tenders: [] });
const { rows, sources, pendingLeads, supersededIds = new Set(), reviewSourceErrors = [] } = await collect(previous, previousRadar, previousReview);
let enrichedRows = rows;
let reviewResult = { results: [] };
let reviewQueue = { updatedAt: now.toISOString(), pendingCount: 0, tenders: [] };
if (!fixturesMode) {
  const manualNotes = await loadJson("data/verified-notes.json", {});
  const automaticNotes = await loadJson(AUTOMATIC_NOTES, {});
  const candidates = new Map();
  for (const row of rows) {
    if (isAggregatorSource(row?.source) || row?.originStatus === "unresolved") continue;
    try {
      const candidate = normalizeTender(row, now);
      if (!isCurrentReviewCandidate(candidate, now, PROJECT.historyDays, PROJECT.openNoDeadlineDays)) continue;
      if (!assessScope(candidate).eligible && scoreTender(candidate, now, { preliminary: true }).score < PROJECT.minimumScore) continue;
      if (!candidates.has(candidate.id) || (candidate.documents?.length || 0) > (candidates.get(candidate.id)?.documents?.length || 0)) {
        candidates.set(candidate.id, candidate);
      }
    } catch { /* neúplný kandidát nemá podklady k posouzení */ }
  }
  const pending = pendingDocumentReviews([...candidates.values()], currentNotes([...candidates.values()], automaticNotes, manualNotes));
  const due = dueReviews(pending, [...candidates.values()], previousReview, now);
  reviewResult = await reviewPendingDocuments(due, [...candidates.values()], now);
  const updatedNotes = { ...automaticNotes, ...reviewResult.notes };
  enrichedRows = attachVerifiedNotes(rows, currentNotes(rows, updatedNotes, manualNotes));

  const remaining = pendingDocumentReviews([...candidates.values()], currentNotes([...candidates.values()], updatedNotes, manualNotes));
  const sourceErrors = [...new Map([...reviewSourceErrors, ...rows.filter((row) => row.documentsFetchError || row.profileFetchError).flatMap((row) => {
    try {
      return isCurrentReviewCandidate(normalizeTender(row, now), now, PROJECT.historyDays, PROJECT.openNoDeadlineDays)
        ? [{ id: `${row.source}:${row.sourceId}`, title: row.title, error: row.documentsFetchError || row.profileFetchError }] : [];
    } catch { return []; }
  })].map((item) => [item.id, item])).values()];
  reviewQueue = buildReviewState({ candidates: [...candidates.values()], remaining,
    results: reviewResult.results, sourceErrors, previous: previousReview, now });
  const retained = new Set([...reviewQueue.tenders, ...previous.tenders].map((row) => row.id));
  const recentNotes = Object.fromEntries(Object.entries(updatedNotes).filter(([id, note]) =>
    retained.has(id) || retainHistory(note.reviewedAt, now)));
  await writeFile(AUTOMATIC_NOTES, `${JSON.stringify(recentNotes, null, 2)}\n`);
}
const currentPrevious = { ...previous, tenders: previous.tenders.filter((row) => !supersededIds.has(row.id)) };
const { dataset, invalidRows, evaluated } = buildDataset({ rows: enrichedRows, sources, previous: currentPrevious, now, fixturesMode });
const radarState = radarDataset(pendingLeads, previousRadar, now);
const reviewById = new Map(reviewQueue.tenders.map((row) => [row.id, row]));
for (const tender of dataset.tenders) {
  const review = reviewById.get(tender.id);
  if (!review?.error || tender.reviewWarnings.length) continue;
  tender.reviewWarnings.push(review.error);
}
dataset.processing = processingOverview(reviewQueue, radarState, sources, dataset.tenders, now, evaluated, previous.processing?.history);
await mkdir("public/data", { recursive: true });
await writeFile(OUTPUT, `${JSON.stringify(publicDataset(dataset), null, 2)}\n`);
if (!fixturesMode) {
  await mkdir("data", { recursive: true });
  await writeFile(STATE, `${JSON.stringify(dataset, null, 2)}\n`);
  await writeFile(RADAR_STATE, `${JSON.stringify(radarState, null, 2)}\n`);
  await writeFile(REVIEW_QUEUE, `${JSON.stringify(reviewQueue, null, 2)}\n`);
}
console.log(`Uloženo ${dataset.tenders.length} relevantních zakázek (${dataset.stats.newThisRun} nových).`);
if (!fixturesMode) console.log(`Podklady: ${reviewQueue.reviewedCount} přečteno, ${reviewQueue.pendingCount} technických opakování, ${reviewQueue.attentionCount} vyhodnocení s omezenými podklady.`);
if (invalidRows.length) console.warn(`Přeskočeno ${invalidRows.length} neplatných položek: ${JSON.stringify(invalidRows.slice(0, 5))}`);
for (const source of sources) {
  console.log(`${source.ok ? "✓" : "!"} ${source.id}: ${source.count || 0}${source.error ? ` — ${source.error}` : ""}`);
}
