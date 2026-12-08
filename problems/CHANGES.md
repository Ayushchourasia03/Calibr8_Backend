# Problem set rewrite: change log

406 files in, 401 files out (5 duplicates merged).

## What changed in every problem
- Statement rewritten from scratch in plain wording; no copied text or examples.
- 3 new examples, each worked out exactly and checked against a reference solution. They are also visible tests 0–2.
- 27 hidden tests: duplicates removed and topped up with generated cases where needed. Every expected output was recomputed by a reference solution run through the real Python template.
- All 5 language templates (C++, C, Java, Python, JavaScript) compile.
- `timeLimit` is now always in **milliseconds** (2000 or 1000). 300 old files had `2`, meaning seconds.

## Renames and slug changes
See `slug_changes.csv` (111 rows):
- 74 renamed: new title and slug, for originality or because the old name described a different task.
- 32 slug fixed: title kept, but the slug pointed to a different problem.
- 5 retired: duplicates, merged into the problem they duplicated:
  - 3sum
  - 4sum
  - add-two-numbers
  - backspace-string-compare
  - max-consecutive-ones-iii

  For these, the newer, better-tested copy kept the classic slug and the old copy was dropped.

## Bugs fixed in the originals
- **can-place-flowers:** the C++ footer declared `int n, n;` and would not compile.
- **fair-candy-swap:** 5 hidden tests expected the output `Infinity Infinity`.
- **Drafting notes in statements:** 3 statements still contained notes such as "Wait:" and "Better:".
- **Thin old files:** 6 had no tags and only 5 tests; add-two-numbers had 400 tests.
- **Duplicate hidden tests:** many files repeated tests; one had 19 copies of the same test.
- **"leetcode" text:** 4 files contained it.

## Company data
- `problem_companies.csv` holds 5,840 rows (one per problem and company) covering 383 of the 401 problems and 453 companies. It is keyed by the **new** slugs.
- `match` is `same` (5,222 rows) or `variant` (618 rows). Variants are close relatives, for example counting instead of listing, or a flattened output. Show them as "similar to a problem asked at…".
- 15 mappings were corrected after reading each problem's real content. For example, the old `search-a-2d-matrix` actually checks a Toeplitz matrix, so its tags now come from that question.
- 18 problems have no company tags because no reported question matches them.
- `private/problem_source_map.csv` records which outside question each problem was matched to. Keep it internal.

## Verification (final run)
- 406/406 built with 0 errors, 401 output files.
- Each file has 30 tests and 3 visible; the examples match the visible tests (values and outputs).
- No duplicate test inputs, no duplicate titles, and no "leetcode" strings.
- Every company row points to an existing slug, with no duplicate (problem, company) pairs.
