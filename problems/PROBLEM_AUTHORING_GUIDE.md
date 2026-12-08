# Calibr8 Problem Authoring Guide

**Read this before you create or edit any problem file or test case.** It applies to people and AI agents alike. Every rule here exists because breaking it caused a real bug, a legal risk, or a broken company tag in the 406-problem cleanup of December 2026.

---

## 1. What a problem file is

Each problem is one JSON file in `problems/`, named `<slug>.json`. The file name and the `slug` field must always match.

| Field | Type | Rule |
|---|---|---|
| `slug` | string | Lowercase words joined by hyphens (`minimum-rate-to-finish-within-h-hours`). Built from the title. Never copied from another site. Must be unique. |
| `title` | string | Plain description of the task (see section 3). |
| `difficulty` | string | `Easy`, `Medium` or `Hard`. |
| `topic` | string | The main topic, e.g. `Array`. |
| `tags` | list of strings | At least one tag. Never empty, never missing. |
| `timeLimit` | integer | **Milliseconds.** Use 1000 or 2000 for normal problems. A value like `2` means 2 ms and makes every submission time out. |
| `memoryLimit` | integer | Megabytes. Default 256. |
| `description` | string | Statement, then `Input Format:`, then `Output Format:` (section 4). |
| `examples` | list | Exactly 3 objects: `order` (int 0-2), `input` (readable form), `output`, `explanation`. |
| `testcases` | list | Exactly 30 objects: `testIndex` (int 0-29), `isVisible` (bool), `input` (stdin text), `output` (expected stdout). |
| `templates` | object | `cpp`, `c`, `java`, `python`, `javascript`, each with `header`, `userTemplate`, `footer`. |

Keep the key order and value types above. `order` and `testIndex` are integers, `isVisible` is a boolean, never the strings `"0"` or `"True"`.

### How the templates work

The program that runs is `header + userTemplate (the user's code) + footer`. The footer reads stdin, calls the user's function and prints the result. So:

- The function name in `userTemplate` must match the name the footer calls, **in all 5 languages**.
- The footer's printing decides the exact output format, e.g. `true`/`false`, space-separated values, `-1` for an empty answer, or 5 decimal places. Test outputs must match that format exactly.
- Parameter names in `userTemplate` should match the words used in the statement.

---

## 2. Originality rules (legal)

Calibr8 must not copy any other platform's content: LeetCode, GeeksforGeeks, HackerRank, InterviewBit, Codeforces, textbooks, or anyone else.

**Never copy:**
- statement text, even rearranged or lightly reworded;
- examples or their explanations. The 2-3 examples a platform publishes are the most recognisable part of a problem, so never reuse their input values;
- test cases, editorials, hints or solution code;
- story-based titles another platform invented ("Koko Eating Bananas", "Rotting Oranges");
- the platform's name, links, problem numbers, slugs taken from their URLs, or "see LeetCode #123".

**Allowed:**
- The underlying algorithmic task. Ideas are not protected.
- Standard names for classic problems that everyone uses: Two Sum, Binary Search, N-Queens, Longest Common Subsequence, Edit Distance, Trapping Rain Water, Climbing Stairs. Titles are not protected by copyright; these names are what students search for.

**How to write an original problem:** decide the task in one sentence, then write the statement from scratch in your own words, without the other version open. Make up new example values. Generate tests with your own generator.

Any file containing the words "leetcode", "geeksforgeeks", "gfg" or a link to another platform fails the check. Note that "leetcode" is also a well-known example string ("leetcode", "leEeetcode"), so don't use it as test data either.

---

## 3. Titles and slugs

1. **Classic problem with a standard name:** keep the standard name ("Two Sum", "Merge Intervals").
2. **Story-based or platform-invented name:** use a plain description of the task instead.
   - "Koko Eating Bananas" -> "Minimum Rate to Finish Within H Hours"
   - "Rotting Oranges" -> "Minimum Time to Spread Across a Grid"
3. **Slug** = the title in lowercase, with non-letters replaced by hyphens.
4. **Never change the slug of a live problem without a migration.** Users' attempts, URLs and company tags point to it. Every slug change must go into `slug_changes.csv` (old slug, new slug, reason) and be applied to the database and redirects in the same release.
5. **Never reuse a retired slug** for a different problem.
6. **The slug must describe the same problem as the title.** In the 2026 cleanup, 38 files had slugs left over from a different problem, such as "Toeplitz Matrix Verification" with the slug `find-winner-on-a-tic-tac-toe-game-check`. That silently gives the problem the wrong company tags.
7. **Before adding a problem, search the folder for the same task.** Five duplicate pairs existed, such as `3sum` and `3sum-triplets-count`. If a duplicate exists, improve the existing file instead of adding a new one.

---

## 4. Writing the statement

Structure of `description`:

```
<statement: 1-4 short paragraphs>

Input Format:
<exactly how stdin is laid out, line by line>

Output Format:
<exactly what is printed>
```

**Statement rules:**
- Say what the input is, what the task is, and what to return, in that order.
- Define every term you use ("back-to-back means...", "a subsequence keeps the order but may skip characters").
- State the tie-breaking and edge rules the tests rely on: "return -1 if none remain", "print with exactly 5 decimal places", "the answer is unique".
- Use the parameter names from the function signature.
- Use plain words and short sentences, and no story unless it helps understanding. If you use a story, invent your own.
- Never leave drafting notes in the text. In 2026, three files contained "Wait:", "Better:" and contradicting arithmetic, and students would have seen them.

**Input/Output Format rules:**
- Describe the exact stdin layout the footer reads ("First line: n k", "Second line: n space-separated integers").
- If strings are on separate lines, say so. Several files said "Single line: s t" while the tests used two lines.
- Trees use level order, with `-1000000` for a missing node. Say so in the Input Format.

---

## 5. Examples and visible tests

- Exactly 3 examples. Make them small, readable and varied: one normal case, one edge case (empty result, single element, all equal), and one that shows a tricky rule.
- Example `input` is the readable form (`nums = [4, -2, 7, 1], target = 3`); `output` is exactly what the program prints (`3`, not `[3]`).
- **Tests 0, 1 and 2 are the examples, in the same order**, with `isVisible: true`, and their stdin must contain exactly the values shown in the example.
- Every explanation must be correct. Check it against the reference solution's output, not by eye.
- Explanations must be finished sentences. No "...", "see the reference", "TODO" or half-worked arithmetic; if a list would be long, name the few items that matter.
- Example inputs must not repeat any hidden test.

---

## 6. Hidden tests

- 27 hidden tests (`isVisible: false`), so 30 in total.
- **No duplicate inputs.** One file had 19 identical tests.
- Cover:
  - edge cases: smallest input, single element, all equal, all negative, already sorted, reverse sorted, no answer, the answer at either end;
  - random medium cases;
  - large cases near the limits, for performance.
- Spread the 27 tests over three tiers, matching the spec's tiered scoring:
  - **Tier 1**: small; brute force passes.
  - **Tier 2**: medium; brute force times out.
  - **Tier 3**: large; only the optimal approach passes within the time limit.
- Generate tests with a seeded random generator so they can be reproduced, and keep the generator next to the reference solution.
- **Expected outputs always come from running the reference solution.** Never type them by hand.
- Keep every test under about 100 KB. If a test needs to be bigger, discuss it first.

---

## 7. Reference solution and verification (mandatory)

Every problem needs a reference solution, at least in Python, that is run through the **real template** (`header + solution + footer`) on every test. A problem is ready only when all of these pass:

1. The reference output equals the expected output on all 30 tests, after trimming trailing spaces and newlines.
2. The reference output for tests 0-2 equals the 3 example outputs.
3. All 5 language templates compile with a stub body: `g++ -fsyntax-only`, `gcc -fsyntax-only`, `javac`, `node --check`, `python -m py_compile`. In 2026, can-place-flowers' C++ footer declared `int n, n;`, so every C++ submission failed.
4. The function name is the same in each language's userTemplate and footer.
5. There are 30 tests, 3 visible, and no duplicate inputs.
6. `timeLimit` is in milliseconds (>= 100), and `tags` is not empty.
7. No other platform's names or links appear anywhere in the file.
8. The statement contains no drafting text, and the examples' explanations agree with their outputs.

**If a hidden test disagrees with the reference,** find out which one is wrong. Never change the expected output just to make it pass. Record every corrected test in the change log.

---

## 8. Company tags

Company tags ("asked at Amazon") live in the database table that links problems and companies (`problem_companies`), not in the problem file.

- **Every tag must point to the slug of a problem that really is that task.** If you rename a slug, update its tags in the same change.
- Each row of `problem_companies.csv` has these columns: `problem_slug, company_id, company_name, frequency, last_asked, match`. There is one row per (problem, company) pair; never add a second row for the same pair.
  - `match`: `same` if it is the same task as the reported question, or `variant` if it is a close variant (for example, counting results instead of listing them, or returning a matrix flattened). Show variants as "similar to a problem asked at…", not "asked at".
  - `last_asked`: one of `30_days`, `3_months`, `6_months`, `over_6_months`, `unknown`.
- The private mapping to the original external question lives in `private/problem_source_map.csv` (`problem_slug, orig_slug, via_leetcode_question, match`). It is internal: **never send it to the API, put it in a public file or show it in the UI.**
- Decide `match` from the problem's **actual content** (statement, function and tests), not from its title or slug. Several old problems had a slug naming one task and content solving another.
- In the backend, tags are joined through `backend/.../companySlugAliases.js` (`companySlugFor(slug)`, `isVariantMatch(slug)`). A problem not listed there uses its own slug. When a problem's slug differs from the matching question's slug, add an alias. Variants also go in the `VARIANTS` set. If nothing matches, add `null`. Never alias by name similarity alone; read the statement and tests first. Afterwards, run `npm run test:problem-company-coverage`; it should report 0 review candidates.
- When you add a new problem, check whether it matches a question in the company data. If it does, add its tags with the right `match` value and add a row to the private map. If it matches nothing, it simply has no company tags; do not borrow tags from a loosely related question.
- When you retire a problem (for example a duplicate), move its tags to the problem it merged into, keep one row per company (the most recent `last_asked`), and log it in `slug_changes.csv` with `change = retired`.

---

## 9. Checklist before you commit

- [ ] Statement written from scratch; no other platform's text, examples, story title or name
- [ ] Title follows section 3; slug matches the title and the file name; no duplicate problem exists
- [ ] 3 examples = tests 0-2; explanations correct
- [ ] 30 tests, no duplicates, tiers covered, outputs produced by the reference solution
- [ ] Reference passes all tests through the real Python template
- [ ] All 5 templates compile; function and parameter names consistent
- [ ] `timeLimit` in ms, `memoryLimit` set, `tags` present
- [ ] Slug changes logged in `slug_changes.csv`; company tags updated