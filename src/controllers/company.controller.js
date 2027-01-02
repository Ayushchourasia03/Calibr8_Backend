import prisma from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { paginate } from "../utils/pagination.js";
import { INTERVIEW_TOPICS } from "../data/interviewTopicMap.js";
import { companySlugFor } from "../data/companySlugAliases.js";
import { companyMark, getCompanyTags } from "../services/companyTags.js";
import { listCatalogRows } from "../utils/problemResolver.js";

// Company interview tags are community-reported; they say a problem was
// reported in that company's interviews, not which round.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,119}$/;
const DIFFICULTIES = ["Easy", "Medium", "Hard"];
const SORTS = ["frequency", "difficulty", "title"];
const TOPIC_BY_LOWER = new Map(INTERVIEW_TOPICS.map((t) => [t.toLowerCase(), t]));
const CACHE_MS = 5 * 60_000;

function slugParam(value, label) {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!SLUG_RE.test(s)) throw new ApiError(400, `Invalid ${label}.`, "INVALID_PARAMETER");
  return s;
}
const first = (v) => (Array.isArray(v) ? v[0] : v);
const listParam = (v) =>
  String(first(v) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
function intParam(v, def, min, max, label) {
  const raw = first(v);
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ApiError(400, `${label} must be an integer from ${min} to ${max}.`, "INVALID_PARAMETER");
  }
  return n;
}
function enumParam(v, allowed, label) {
  const raw = first(v);
  if (raw === undefined || raw === "") return null;
  const hit = allowed.find((a) => a.toLowerCase() === String(raw).trim().toLowerCase());
  if (!hit) throw new ApiError(400, `${label} must be one of: ${allowed.join(", ")}.`, "INVALID_PARAMETER");
  return hit;
}

/**
 * In-memory cache for company data, which only changes when the import script
 * runs. Entries expire after `ttlMs`; at most `max` entries are kept (oldest
 * dropped first). Concurrent misses for one key share a single database query.
 * Per instance: after an import, data can be up to `ttlMs` old (or restart).
 * With `serveStale`, an expired value is still given at once while one query replaces it.
 */
function createCache({ ttlMs, max, serveStale = false }) {
  const entries = new Map(); // key -> { at, value }
  const pending = new Map(); // key -> Promise
  return async function get(key, load) {
    const hit = entries.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    if (pending.has(key)) return serveStale && hit ? hit.value : pending.get(key);
    const p = load()
      .then((value) => {
        entries.delete(key);
        entries.set(key, { at: Date.now(), value });
        while (entries.size > max) entries.delete(entries.keys().next().value);
        return value;
      })
      .finally(() => pending.delete(key));
    pending.set(key, p);
    if (serveStale && hit) {
      p.catch(() => {}); // the next request tries again
      return hit.value;
    }
    return p;
  };
}
const COMPANY_DATA_TTL_MS = 10 * 60_000;
// Largest company (Google, 2,416 rows) is about 0.5 MB in memory: 100 companies stay well under 50 MB.
const companyRowsCache = createCache({ ttlMs: COMPANY_DATA_TTL_MS, max: 100 });
const problemCompaniesCache = createCache({ ttlMs: COMPANY_DATA_TTL_MS, max: 2000 });
const sharedCache = createCache({ ttlMs: CACHE_MS, max: 4, serveStale: true });

// Problems we host, by LeetCode slug (see data/companySlugAliases.js). When two of ours
// map to one question, the one whose own slug matches wins.
// Shorter TTL than the company data, so newly added problems light up within 5 minutes.
function hostedProblems() {
  return sharedCache("hosted", async () => {
    const rows = await prisma.problem.findMany({
      where: { isPublished: true },
      select: { slug: true, problemNumber: true, title: true, difficulty: true },
      orderBy: { problemNumber: "asc" },
    });
    const bySlug = new Map();
    for (const p of rows) {
      const key = companySlugFor(p.slug);
      if (key && (!bySlug.has(key) || p.slug === key)) bySlug.set(key, p);
    }
    return bySlug;
  });
}

/** A company and all its question rows; `null` for an unknown company (also cached). */
function companyRows(slug) {
  return companyRowsCache(slug, async () => {
    const [company, links] = await Promise.all([
      prisma.company.findUnique({ where: { slug }, select: { slug: true, name: true, questionCount: true } }),
      prisma.companyQuestion.findMany({
        where: { companySlug: slug },
        select: {
          frequency: true,
          question: { select: { slug: true, title: true, difficulty: true, topics: true } },
        },
      }),
    ]);
    return company ? { company, links } : null;
  });
}

function allCompanies() {
  return sharedCache("companies", async () => {
    const hosted = await hostedProblems();
    const [companies, hostedCounts] = await Promise.all([
      prisma.company.findMany({ select: { slug: true, name: true, questionCount: true } }),
      prisma.companyQuestion.groupBy({
        by: ["companySlug"],
        where: { questionSlug: { in: [...hosted.keys()] } },
        _count: { _all: true },
      }),
    ]);
    const hostedBy = new Map(hostedCounts.map((h) => [h.companySlug, h._count._all]));
    return companies.map((c) => ({ ...c, hostedCount: hostedBy.get(c.slug) ?? 0 }));
  });
}

/**
 * GET /api/companies
 * ?search=goo  ?minQuestions=5  ?sort=questions|name  ?hostedOnly=true
 * problemCount: how many rows GET /api/problems?company=<slug> lists
 * ?page=1  ?limit=50 (max 100); without them the whole list is returned
 */
export const getCompanies = async (req, res, next) => {
  try {
    const search = String(first(req.query.search) ?? "").trim().toLowerCase().slice(0, 100);
    const minQuestions = intParam(req.query.minQuestions, 1, 1, 100000, "minQuestions");
    const sort = enumParam(req.query.sort, ["questions", "name"], "sort") ?? "questions";
    const hostedOnly = String(first(req.query.hostedOnly) ?? "") === "true";

    let list = (await allCompanies()).filter(
      (c) =>
        c.questionCount >= minQuestions &&
        (!hostedOnly || c.hostedCount > 0) &&
        (!search || c.name.toLowerCase().includes(search) || c.slug.includes(search)),
    );
    list = [...list].sort((a, b) =>
      sort === "name"
        ? a.name.localeCompare(b.name)
        : b.questionCount - a.questionCount || a.name.localeCompare(b.name),
    );
    const { items, meta } = paginate(list, req.query);
    const tags = await getCompanyTags();
    res.status(200).json({
      success: true,
      count: items.length,
      ...meta,
      companies: items.map((c) => ({ ...c, problemCount: tags.companies.get(c.slug)?.problemCount ?? 0 })),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:slug/problems
 * ?topic=Array,Hash Table (all must match)  ?difficulty=Easy,Medium
 * ?hosted=true|false  ?search=sum  ?sort=frequency|difficulty|title
 * ?page=1  ?limit=50 (max 100)
 */
export const getCompanyProblems = async (req, res, next) => {
  try {
    const slug = slugParam(req.params.slug, "company");
    const topics = listParam(req.query.topic).map((t) => {
      const hit = TOPIC_BY_LOWER.get(t.toLowerCase());
      if (!hit) throw new ApiError(400, `Unknown topic "${t.slice(0, 50)}".`, "INVALID_PARAMETER");
      return hit;
    });
    const difficulties = listParam(req.query.difficulty).map((d) => enumParam(d, DIFFICULTIES, "difficulty"));
    const hostedRaw = first(req.query.hosted);
    if (hostedRaw !== undefined && hostedRaw !== "true" && hostedRaw !== "false") {
      throw new ApiError(400, "hosted must be true or false.", "INVALID_PARAMETER");
    }
    const search = String(first(req.query.search) ?? "").trim().toLowerCase().slice(0, 100);
    const sort = enumParam(req.query.sort, SORTS, "sort") ?? "frequency";
    const page = intParam(req.query.page, 1, 1, 10000, "page");
    const limit = intParam(req.query.limit, 50, 1, 100, "limit");

    const [data, hosted] = await Promise.all([companyRows(slug), hostedProblems()]);
    if (!data) throw new ApiError(404, "Company not found.", "COMPANY_NOT_FOUND");
    const { company, links } = data;

    const all = links.map((l) => {
      const p = hosted.get(l.question.slug);
      return {
        slug: l.question.slug,
        title: l.question.title,
        difficulty: l.question.difficulty,
        topics: l.question.topics,
        frequency: l.frequency,
        hosted: Boolean(p),
        problem: p ? { slug: p.slug, problemNumber: p.problemNumber, title: p.title, difficulty: p.difficulty } : null,
      };
    });

    // Everything except the topic filter, so topic counts show what each topic choice would give.
    const base = all.filter(
      (q) =>
        (!difficulties.length || difficulties.includes(q.difficulty)) &&
        (hostedRaw === undefined || q.hosted === (hostedRaw === "true")) &&
        (!search || q.title.toLowerCase().includes(search)),
    );
    const filtered = base.filter((q) => topics.every((t) => q.topics.includes(t)));

    const topicCounts = new Map();
    for (const q of base) for (const t of q.topics) topicCounts.set(t, (topicCounts.get(t) ?? 0) + 1);

    const byFreq = (a, b) => (b.frequency ?? -1) - (a.frequency ?? -1);
    const cmp = {
      frequency: byFreq,
      difficulty: (a, b) => DIFFICULTIES.indexOf(a.difficulty) - DIFFICULTIES.indexOf(b.difficulty) || byFreq(a, b),
      title: (a, b) => a.title.localeCompare(b.title),
    }[sort];
    filtered.sort((a, b) => cmp(a, b) || a.title.localeCompare(b.title));

    res.status(200).json({
      success: true,
      company,
      total: filtered.length,
      page,
      limit,
      totalPages: Math.ceil(filtered.length / limit),
      problems: filtered.slice((page - 1) * limit, page * limit),
      filters: {
        topics: [...topicCounts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
        difficulties: DIFFICULTIES.map((d) => ({ name: d, count: base.filter((q) => q.difficulty === d).length })),
      },
      note: "Community-reported interview data; shows that a problem was reported for this company, not the round.",
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/problems/:slug/companies
 * Companies whose interviews reported this problem. Well-known companies first:
 * ordered by how many questions the data holds for each, then frequency.
 * `top` are the ones where it ranks highest among their own questions. A problem
 * without reports gets `related` instead: who asks most about its topic and level.
 */
export const getProblemCompanies = async (req, res, next) => {
  try {
    const slug = slugParam(req.params.slug, "problem slug");
    const questionSlug = companySlugFor(slug);
    const companies = !questionSlug ? [] : await problemCompaniesCache(questionSlug, async () => {
      const links = await prisma.companyQuestion.findMany({
        where: { questionSlug },
        select: { frequency: true, company: { select: { slug: true, name: true, questionCount: true } } },
      });
      return links
        .sort(
          (a, b) =>
            b.company.questionCount - a.company.questionCount ||
            (b.frequency ?? -1) - (a.frequency ?? -1) ||
            a.company.name.localeCompare(b.company.name),
        )
        .map((l) => ({ slug: l.company.slug, name: l.company.name, frequency: l.frequency }));
    });
    const tags = await getCompanyTags().catch(() => null);
    const mark = companyMark(tags, slug);
    let related = null;
    if (!companies.length && tags) {
      const row = (await listCatalogRows()).find((p) => p.slug === slug);
      const list = row && tags.related.get(`${row.topic}|${row.difficulty}`);
      if (list?.length) related = { topic: row.topic, difficulty: row.difficulty, companies: list };
    }
    res.status(200).json({
      success: true,
      problemSlug: slug,
      count: companies.length,
      match: mark.companyMatch,
      top: mark.companies,
      companies,
      related,
    });
  } catch (err) {
    next(err);
  }
};
