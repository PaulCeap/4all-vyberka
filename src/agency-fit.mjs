import { SERVICE_AREAS } from "./config.mjs";
import { searchable } from "./model.mjs";
import { assessScope } from "./scope.mjs";

const CORE = new Set(["pr", "content", "ai", "strategy", "training"]);
const CREATIVE_MARKETING = /\b(?:marketingov\w* strateg\w*|kreativn\w* kampan\w*|marketingov\w* kampan\w*|branding)\b/;
const BUNDLED_DELIVERY = /\b(?:tisk a dodavan\w*|tisk a distribuc\w*|reklamn\w* predmet\w*|nakup medialn\w* prostor\w*|zajisten\w* medialn\w* prostor\w*)\b/;
const SPONSORSHIP = /\b(?:cobrand\w*|co-brand\w*|sponzoring\w*)\b/;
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
  const onlySponsorship = SPONSORSHIP.test(title) && !areas.some((id) => CORE.has(id));
  const excluded = scope.excluded || EXCLUDED_PURCHASE.test(title) || onlySponsorship;
  const specificBuyer = tender.buyer && !/^(?:neuveden|zadavatel z |komercni zadavatel)/.test(searchable(tender.buyer));
  const serviceLabel = SERVICE_AREAS.filter((area) => areas.includes(area.id));
  const vendorSpecific = VENDOR_SPECIFIC.test(title);
  const coreService = areas.some((id) => CORE.has(id)) || CREATIVE_MARKETING.test(searchable(description));
  const coreInTitle = primaryAreas.some((id) => CORE.has(id)) || CREATIVE_MARKETING.test(title);
  const bundled = BUNDLED_DELIVERY.test(title);
  const supportingRole = SUBORDINATE.test(title) || vendorSpecific || bundled || !coreService;
  let score = 0;
  let reason = "Podklady nepopisují konkrétní službu 4all.";
  if (onlySponsorship) reason = "Zadání hledá partnera pro spojení značek, nedokládá nákup agenturní služby.";
  else if (excluded) reason = "Předmětem je dodávka mimo služby 4all.";
  else if (!specificBuyer) reason = "Chybí ověřený konkrétní zadavatel.";
  else if (hasScope && areas.length) {
    const labels = serviceLabel.map((area) => area.label).join(", ");
    if (supportingRole) {
      score = vendorSpecific ? 42 : 55;
      reason = `Možná spolupráce nebo dílčí plnění. Podklady uvádějí ${labels}.`;
      if (vendorSpecific) reason += " Poptávka jmenuje konkrétního vlastníka mediálního prostoru.";
      else if (bundled) reason += " Počítat také s nákupem médií nebo dodávkou tisku podle zadání.";
    } else {
      score = coreInTitle ? 80 : 65;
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
