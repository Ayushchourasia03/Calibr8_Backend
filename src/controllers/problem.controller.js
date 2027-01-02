import { ApiError } from "../utils/ApiError.js";
import { paginate } from "../utils/pagination.js";
import { getUserTemplate } from "../utils/codeBuilder.js";
import { resolveProblem, resolvePublishedProblem, listAllProblems } from "../utils/problemResolver.js";
import { companyMark, getCompanyTags } from "../services/companyTags.js";

export { resolveProblem, listAllProblems };

export const getAllProblems = async (req, res, next) => {
  try {
    if (req.query.status && !["solved", "todo"].includes(req.query.status)) {
      throw new ApiError(
        400,
        "Status must be either 'solved' or 'todo'.",
        "INVALID_STATUS",
      );
    }

    const company = req.query.company === undefined ? "" : String(req.query.company).trim().toLowerCase();
    if (company && !/^[a-z0-9][a-z0-9-]{0,119}$/.test(company)) {
      throw new ApiError(400, "Invalid company.", "INVALID_PARAMETER");
    }

    // The list still opens when company tags cannot be read, unless one company was asked for.
    const tagsLoad = getCompanyTags();
    const [all, tags] = await Promise.all([
      listAllProblems({ ...req.query, userId: req.user?.id }),
      company ? tagsLoad : tagsLoad.catch(() => null),
    ]);
    const asked = (p) => tags.bySlug.get(p.slug)?.frequency.get(company);
    const data = company ? all.filter((p) => asked(p) !== undefined) : all;
    if (company && !req.query.sort) {
      data.sort((a, b) => (asked(b) ?? -1) - (asked(a) ?? -1)); // most asked there first
    } else if (req.query.sort === "acceptance") {
      data.sort((a, b) => (b.acceptanceRate ?? -1) - (a.acceptanceRate ?? -1));
    } else if (req.query.sort === "points") {
      data.sort((a, b) => (b.points ?? 0) - (a.points ?? 0));
    }
    const { items, meta } = paginate(data, req.query);
    res.status(200).json({
      success: true,
      count: items.length,
      ...meta,
      ...(company && { company: tags.companies.get(company) ?? null }),
      data: items.map((p) => ({
        ...p,
        ...companyMark(tags, p.slug),
        ...(company && { companyFrequency: asked(p) }),
      })),
    });
  } catch (err) {
    next(err);
  }
};

export const getProblemBySlug = async (req, res, next) => {
  try {
    const problem = await resolvePublishedProblem(req.params.slug);
    if (!problem) {
      throw new ApiError(
        404,
        `Problem '${req.params.slug}' not found.`,
        "NOT_FOUND",
      );
    }

    const rawTemplates = problem.templatesMap || {};
    const userTemplates = {};
    for (const lang of Object.keys(rawTemplates)) {
      userTemplates[lang] = getUserTemplate(problem, lang);
    }

    const visibleTestcases = (problem.testcases || [])
      .filter((testcase) => testcase.isVisible === true)
      .map((testcase) => ({
        testIndex: testcase.testIndex,
        isVisible: true,
        input: testcase.stdinSmall ?? testcase.input ?? "",
        output: testcase.expectedSmall ?? testcase.output ?? "",
        stdinSmall: testcase.stdinSmall ?? testcase.input ?? "",
        expectedSmall: testcase.expectedSmall ?? testcase.output ?? "",
      }));

    const examples = (problem.examples || [])
      .slice()
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((ex) => ({
        id: ex.id,
        order: ex.order,
        input: ex.input,
        output: ex.output,
        explanation: ex.explanation ?? null,
      }));

    res.status(200).json({
      success: true,
      data: {
        id: problem.id,
        problemNumber: problem.problemNumber,
        slug: problem.slug,
        title: problem.title,
        description: problem.description,
        difficulty: problem.difficulty,
        points: problem.points,
        timeLimit: problem.timeLimit,
        memoryLimit: problem.memoryLimit,
        solvedCount: problem.solvedCount ?? 0,
        tags: problem.tags || [],
        examples,
        testcases: visibleTestcases,
        templates: userTemplates,
        userTemplates,
        // problem.templates may be an array (DB) or a language-keyed object
        // (JSON problems); templatesMap covers both. Never expose header/footer.
        templatesArray: Object.keys(rawTemplates).map((language) => ({
          language,
          code: userTemplates[language] ?? "",
        })),
      },
    });
  } catch (err) {
    next(err);
  }
};

export const getProblemStarterTemplate = async (req, res, next) => {
  try {
    const problem = await resolvePublishedProblem(req.params.slug);
    if (!problem) {
      throw new ApiError(
        404,
        `Problem '${req.params.slug}' not found.`,
        "NOT_FOUND",
      );
    }

    const language = String(req.query.language || "")
      .trim()
      .toLowerCase();
    
    if (!language) {
      const userTemplates = {};
      for (const lang of Object.keys(problem.templatesMap || {})) {
        userTemplates[lang] = getUserTemplate(problem, lang);
      }
      return res
        .status(200)
        .json({ success: true, data: { slug: problem.slug, templates: userTemplates } });
    }

    const template = getUserTemplate(problem, language);
    if (!template) {
      throw new ApiError(
        404,
        `No ${language} template found for this problem.`,
        "NOT_FOUND",
      );
    }

    res.status(200).json({
      success: true,
      data: { slug: problem.slug, language, template },
    });
  } catch (err) {
    next(err);
  }
};
