export function publicTestResults(results) {
  return results.map((testcase) => {
    if (testcase.isVisible) return testcase;

    // No per-case time or memory for hidden cases (AUDIT-030): across
    // resubmissions they reveal facts about the hidden input (its size, a
    // branch taken). The submission's overall time and memory stay available.
    return {
      testIndex: testcase.testIndex,
      isVisible: false,
      passed: testcase.passed,
      status: testcase.status,
    };
  });
}
