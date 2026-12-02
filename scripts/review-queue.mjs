import { appendFile, readFile } from "node:fs/promises";

const dataset = JSON.parse(await readFile("public/data/tenders.json", "utf8"));
const queue = JSON.parse(await readFile("data/review-queue.json", "utf8"));
const processing = dataset.processing || {};
console.log(JSON.stringify({ published: dataset.tenders.length, reviews: queue.counts,
  radar: processing.radar, outstanding: processing.items || [] }, null, 2));
const clean = (value) => String(value || "").replace(/[\r\n|]/g, " ").slice(0, 350);
if (process.env.GITHUB_STEP_SUMMARY && !process.argv.includes("--check")) {
  const rows = (processing.items || []).map((item) =>
    `| ${clean(item.title)} | ${clean(item.status)} | ${clean(item.reason)} |`).join("\n");
  await appendFile(process.env.GITHUB_STEP_SUMMARY,
    `## Zpracování zakázek\n\nPublikováno: ${dataset.tenders.length}. Interní technická opakování: ${queue.pendingCount || 0}. Omezené podklady: ${queue.attentionCount || 0}.\n\n| Zakázka | Stav | Důvod |\n|---|---|---|\n${rows}\n`);
}
if (process.argv.includes("--check") && (processing.items || []).length) {
  console.error("Přehled obsahuje položky bez výsledku zpracování.");
  process.exitCode = 1;
}
