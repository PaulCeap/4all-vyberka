import { SERVICE_AREAS } from "./config.mjs";
import { searchable } from "./model.mjs";
import { assessScope } from "./scope.mjs";

const CORE = new Set(["pr", "content", "ai"]);
const EXCLUDED_PURCHASE = /^(?:dodavk\w*|obnov\w*|nakup\w*|porizen\w*|pronajem\w*|servis\w*)\s+(?:.*?\s)?(?:pristroj\w*|kamer\w*|licenc\w*|hardware|vozidl\w*|projekcni technik\w*|nakladni automobil\w*)\b/;
const SUBORDINATE = /^(?:tisk a distribuce|tisk periodik|polygraf|pronajem|dodani reklamni\w* predmet|catering|dodavka reklamni\w* predmet)/;
const VENDOR_SPECIFIC = /\b(?:v ramci tistenych titulu mafra|exkluzivni medialni prostor)\b/;

export function assessAgencyFit(tender, now) {
  const title = searchable(tender.title);
  const description = String(tender.summary || "");
  const scope = assessScope(tender);
  const primaryAreas = assessScope({ title: "", summary: title }).contentAreas;
  const areas = [...new Set([...primaryAreas, ...scope.contentAreas])];
  const hasScope = scope.contentAreas.length > 0 && (description.length >= 40 || tender.verifiedFacts?.length);
  const excluded = scope.excluded || EXCLUDED_PURCHASE.test(title);
  const specificBuyer = tender.buyer && !/^(?:neuveden|zadavatel z |komercni zadavatel)/.test(searchable(tender.buyer));
  const serviceLabel = SERVICE_AREAS.filter((area) => areas.includes(area.id));
  const vendorSpecific = VENDOR_SPECIFIC.test(title);
  const supportingRole = SUBORDINATE.test(title) || vendorSpecific || !areas.some((id) => CORE.has(id));
  let score = 0;
  let reason = "Podklady nepopisují konkrétní službu 4all.";
  if (excluded) reason = "Předmětem je dodávka mimo služby 4all.";
  else if (!specificBuyer) reason = "Chybí ověřený konkrétní zadavatel.";
  else if (hasScope && areas.length) {
    const labels = serviceLabel.map((area) => area.label).join(", ");
    if (supportingRole) {
      score = vendorSpecific ? 42 : 55;
      reason = `Možná spolupráce nebo dílčí plnění. Podklady uvádějí ${labels}.`;
      if (vendorSpecific) reason += " Poptávka jmenuje konkrétního vlastníka mediálního prostoru.";
    } else {
      score = primaryAreas.some((area) => CORE.has(area)) ? 80 : 65;
      reason = `V poptávaném plnění je ${labels}.`;
    }
  }
  return {
    score,
    level: score >= 75 ? "strong" : score >= 55 ? "good" : score >= 42 ? "watch" : "low",
    reasons: [reason],
    negativeSignals: [],
    categories: serviceLabel.map(({ id, label }) => ({ id, label, score })),
    deadlineDays: tender.deadline ? Math.ceil((new Date(tender.deadline) - now) / 86_400_000) : null,
  };
}
