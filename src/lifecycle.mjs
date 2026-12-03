import { PROJECT } from "./config.mjs";
import { searchable } from "./model.mjs";

export const DAY = 86_400_000;
export const RADAR_DAYS = 7;
export const HISTORY_RETENTION_DAYS = 30;

export function retainHistory(date, now) {
  const age = now - new Date(date || 0);
  return Number.isFinite(age) && age < HISTORY_RETENTION_DAYS * DAY;
}


export function opportunityState(row, now, project = PROJECT) {
  if (row.status === "closed") return ["expired", "Zdroj oznámil ukončení nebo zrušení."];
  if (row.deadline) return new Date(row.deadline) > now
    ? ["current", ""] : ["expired", "Lhůta již uplynula."];
  if (/\b(?:dns|dynamick\w* nakupn\w* system\w*)\b/.test(searchable(row.title))) {
    return ["inactive", "Rámec DNS bez doložené otevřené lhůty. Samostatnou výzvu posuzujeme zvlášť."];
  }
  if (row.source === "nen") return ["inactive", "NEN nedokládá otevřenou lhůtu pro podání."];
  const since = new Date(row.publishedAt || row.firstSeenAt || 0);
  const maxDays = row.opportunityType === "market-signal" ? project.signalHistoryDays :
    row.status === "open" ? project.openNoDeadlineDays : Math.min(project.historyDays, 14);
  if (since <= now && now - since <= maxDays * DAY) return ["current", ""];
  return ["expired", "Bez doložené lhůty a mimo období pro nové příležitosti."];
}

export function radarIsStale(row, now) {
  if (row.deadline && new Date(row.deadline) <= now) return true;
  if (row.deadline && new Date(row.deadline) > now) return false;
  const since = new Date(row.publishedAt || row.firstSeenAt || 0);
  return !(since <= now && now - since <= RADAR_DAYS * DAY);
}
