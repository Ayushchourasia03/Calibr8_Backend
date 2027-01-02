import prisma from "../config/db.js";
import { companySlugFor, isVariantMatch } from "../data/companySlugAliases.js";
import { listCatalogRows } from "../utils/problemResolver.js";

// Which companies reported each of our problems, for the problem list: marks on
// every row, and the questions of one company with its most asked first.
// The data is community-reported and only changes with the import script.
const TTL_MS = Number(process.env.COMPANY_TAGS_CACHE_TTL_MS ?? 10 * 60_000);
// A company with a handful of reports gives every one of them a high frequency,
// so its word counts less until it has this many.
const TRUSTED_REPORTS = 60;
export const TOP_COMPANIES = 5;

const weight = (frequency, company) =>
  (frequency ?? 0) * Math.min(1, (company.questionCount || 0) / TRUSTED_REPORTS);
const byWeight = (a, b) => b.weight - a.weight || b.reports - a.reports || a.name.localeCompare(b.name);
const named = ({ slug, name }) => ({ slug, name });

/**
 * @param problems rows with slug, topic and difficulty
 * @param links    rows of company_questions with their company
 * @returns {{ bySlug: Map, companies: Map, related: Map }} the tags of each problem; name, number of
 * problems and topics of each company; companies per topic and level
 */
export function buildCompanyTags(problems, links) {
  const byQuestion = new Map();
  for (const { questionSlug, frequency, company } of links) {
    if (!byQuestion.has(questionSlug)) byQuestion.set(questionSlug, []);
    byQuestion.get(questionSlug).push({
      slug: company.slug,
      name: company.name,
      frequency,
      reports: company.questionCount || 0,
      weight: weight(frequency, company),
    });
  }
  for (const list of byQuestion.values()) list.sort(byWeight);

  const bySlug = new Map();
  const companies = new Map();
  for (const { slug, topic } of problems) {
    const question = companySlugFor(slug);
    const list = (question && byQuestion.get(question)) || [];
    if (!list.length) continue;
    bySlug.set(slug, {
      // "variant": a close relative of the reported question, never worded as the same one
      match: isVariantMatch(slug) ? "variant" : "same",
      top: list.slice(0, TOP_COMPANIES).map(named),
      count: list.length,
      frequency: new Map(list.map((c) => [c.slug, c.frequency])),
    });
    for (const c of list) {
      if (!companies.has(c.slug)) companies.set(c.slug, { ...named(c), problemCount: 0, topics: {} });
      const company = companies.get(c.slug);
      company.problemCount += 1;
      company.topics[topic] = (company.topics[topic] ?? 0) + 1;
    }
  }

  // For a problem nobody reported: who asks most about the same topic at the same level.
  const levels = new Map();
  for (const p of problems) {
    if (bySlug.get(p.slug)?.match !== "same") continue;
    const key = `${p.topic}|${p.difficulty}`;
    if (!levels.has(key)) levels.set(key, new Map());
    const sums = levels.get(key);
    for (const c of byQuestion.get(companySlugFor(p.slug))) {
      const sum = sums.get(c.slug) ?? { ...c, weight: 0 };
      sum.weight += c.weight;
      sums.set(c.slug, sum);
    }
  }
  const related = new Map(
    [...levels].map(([key, sums]) => [key, [...sums.values()].sort(byWeight).slice(0, TOP_COMPANIES).map(named)]),
  );
  return { bySlug, companies, related };
}

let cache = null; // { value, expiresAt }
let pending = null;

function refresh() {
  pending ??= (async () => {
    const problems = await listCatalogRows();
    const questions = [...new Set(problems.map((p) => companySlugFor(p.slug)).filter(Boolean))];
    const links = await prisma.companyQuestion.findMany({
      where: { questionSlug: { in: questions } },
      select: {
        questionSlug: true,
        frequency: true,
        company: { select: { slug: true, name: true, questionCount: true } },
      },
    });
    const value = buildCompanyTags(problems, links);
    cache = { value, expiresAt: Date.now() + TTL_MS };
    return value;
  })().finally(() => {
    pending = null;
  });
  return pending;
}

/** The tags of every problem. An expired copy is served while one refresh runs in the background. */
export async function getCompanyTags() {
  if (!cache) return refresh();
  if (cache.expiresAt <= Date.now()) refresh().catch(() => {});
  return cache.value;
}

/** What a problem row says about companies. */
export function companyMark(tags, slug) {
  const t = tags?.bySlug.get(slug);
  return { companies: t?.top ?? [], companyCount: t?.count ?? 0, companyMatch: t?.match ?? null };
}
