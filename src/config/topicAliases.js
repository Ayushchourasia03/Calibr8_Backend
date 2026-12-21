export const TOPIC_ALIASES = Object.freeze({
  "dsa-arrays": "array",
  "dsa-strings": "string",
  "dsa-recursion": "recursion",
  "dsa-graphs": "graphs",
  "dsa-sliding-window": "sliding-window",
  "dsa-dp": "dynamic-programming",
  "dsa-graphs-dp": "dynamic-programming",
  "dsa-linked-list": "linked-list",
  "dsa-stack-queue": "stack",
  "dsa-trees": "trees",
});

export function canonicalTopic(slug) {
  return TOPIC_ALIASES[slug] ?? slug;
}
