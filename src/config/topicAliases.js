export const TOPIC_ALIASES = Object.freeze({
  "dsa-arrays": "array",
  "dsa-strings": "string",
  "dsa-recursion": "recursion",
  "dsa-graphs": "graph",
  "dsa-sliding-window": "sliding-window",
  "dsa-dp": "dynamic-programming",
  "dsa-graphs-dp": "dynamic-programming",
  "dsa-linked-list": "linked-list",
  "dsa-stack-queue": "stack",
  "dsa-trees": "tree",
});

export function canonicalTopic(slug) {
  // Own keys only: "constructor" and the like come straight from request bodies.
  return Object.hasOwn(TOPIC_ALIASES, slug) ? TOPIC_ALIASES[slug] : slug;
}
