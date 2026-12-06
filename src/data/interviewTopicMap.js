// Company-interview data comes with 175 topic names, many of them niche
// (e.g. "Dancing Links", "Manacher") or duplicates ("Sort" / "Sorting").
// The import maps each to one of these filterable topics. A name not listed
// in TOPIC_ALIASES and not already one of these topics is kept as-is, and the
// import reports it.
export const INTERVIEW_TOPICS = [
  "Array", "String", "Hash Table", "Math", "Dynamic Programming", "Sorting", "Greedy",
  "Depth-First Search", "Breadth-First Search", "Binary Search", "Matrix", "Bit Manipulation",
  "Tree", "Binary Tree", "Binary Search Tree", "Prefix Sum", "Two Pointers", "Sliding Window",
  "Heap (Priority Queue)", "Stack", "Monotonic Stack", "Queue", "Linked List", "Graph",
  "Shortest Path", "Topological Sort", "Union-Find", "Trie", "Backtracking", "Recursion",
  "Divide and Conquer", "Counting", "Simulation", "Design", "Enumeration", "Number Theory",
  "Combinatorics", "Geometry", "Game Theory", "Segment Tree", "Binary Indexed Tree",
  "Ordered Set", "String Matching", "Probability & Randomized", "Interactive", "Database",
  "Shell", "Concurrency",
];

const group = (target, names) => Object.fromEntries(names.map((n) => [n, target]));

export const TOPIC_ALIASES = {
  ...group("Graph", [
    "Graph Theory", "Directed Acyclic Graph", "Bipartite Graph", "Graph Coloring", "Eulerian Circuit",
    "Eulerian Path", "Eulerian Graph", "Semi-Eulerian Graph", "Hamiltonian Path", "Planar Graph",
    "Biconnected Component", "Bridge (Graph)", "Articulation Point", "Strongly Connected Component",
    "Kosaraju's Algorithm", "Tarjan's SCC Algorithm", "Matching (Graph)", "Maximum Matching",
    "Perfect Matching", "Hungarian Algorithm", "Flow Network", "Maximum Flow", "Minimum Cut",
    "Minimum-Cost Flow", "Edmonds–Karp Algorithm", "Dinic's Algorithm", "MPM Algorithm",
    "Push-Relabel Algorithm", "Successive Shortest Path Algorithm", "Minimum Spanning Tree",
    "Prim's Algorithm", "Kruskal's Algorithm", "Borůvka's Algorithm",
  ]),
  ...group("Breadth-First Search", ["Bidirectional Search", "0-1 BFS"]),
  ...group("Shortest Path", [
    "Dijkstra's Algorithm", "Bellman–Ford Algorithm", "Floyd–Warshall Algorithm", "A* Search",
    "Heuristic Search", "K Shortest Path",
  ]),
  ...group("Tree", ["Lowest Common Ancestor", "Binary Lifting", "DP on Trees", "Cartesian Tree", "K-D Tree"]),
  ...group("Ordered Set", ["Treap", "Splay Tree"]),
  ...group("Segment Tree", ["Sparse Table", "Range Minimum/Maximum Query", "Sqrt Decomposition", "Persistent Data Structure"]),
  ...group("Dynamic Programming", [
    "Memoization", "Knapsack Problem", "0-1 Knapsack", "Complete Knapsack", "Multiple Knapsack",
    "Mixed Knapsack", "Longest Increasing Subsequence", "Longest Common Subsequence",
  ]),
  ...group("Sorting", [
    "Sort", "Merge Sort", "Quicksort", "Quickselect", "Bubble Sort", "Counting Sort", "Bucket Sort",
    "Radix Sort", "Timsort", "Tournament Sort", "Sweep Line",
  ]),
  ...group("Geometry", ["Polygons", "Convex Hull", "Triangulation", "Minimum Enclosing Circle", "Nearest Pair of Points"]),
  ...group("Number Theory", [
    "Greatest Common Divisor", "Euclidean Algorithm", "Extended Euclidean Algorithm", "Bézout's Lemma",
    "Least Common Multiple", "Prime Factorization", "Primality Test", "Sieve Theory", "Prime Number Sieve",
    "Fermat's Little Theorem", "Euler's Theorem", "Euler's Totient Function",
  ]),
  ...group("Math", ["Brainteaser", "Pigeonhole Principle", "Newton's Method", "Linear Algebra"]),
  ...group("Combinatorics", ["Inclusion-Exclusion Principle"]),
  ...group("Binary Search", ["Ternary Search"]),
  ...group("Game Theory", ["Minimax", "Zero-Sum Game", "Impartial Game", "Nim Game", "Sprague–Grundy Theorem"]),
  ...group("String Matching", [
    "Rolling Hash", "Knuth–Morris–Pratt Algorithm", "Z Algorithm", "Boyer–Moore String-Search Algorithm",
    "Aho–Corasick Algorithm", "Suffix Array", "Suffix Automaton", "Suffix Tree", "Manacher",
    "Lyndon Factorization", "Lexicographically Minimal String Rotation",
  ]),
  ...group("Counting", ["Boyer–Moore Majority Vote Algorithm"]),
  ...group("Stack", ["Bracket Sequences"]),
  ...group("Linked List", ["Doubly-Linked List"]),
  ...group("Two Pointers", ["Floyd's Cycle Finding Algorithm"]),
  ...group("Hash Table", ["Hash Function"]),
  ...group("Bit Manipulation", ["Bitmask"]),
  ...group("Queue", ["Monotonic Queue"]),
  ...group("Design", ["Data Stream", "Iterator"]),
  ...group("Divide and Conquer", ["Meet in the Middle"]),
  ...group("Enumeration", ["Brute-Force Search"]),
  ...group("Backtracking", ["Algorithm X", "Dancing Links"]),
  ...group("Probability & Randomized", ["Randomized", "Probability and Statistics", "Reservoir Sampling", "Rejection Sampling"]),
  ...group("Heap (Priority Queue)", ["Heap"]),
};

const CANONICAL = new Set(INTERVIEW_TOPICS);

/** Map a source topic list ("Array, Hash Table") to unique filterable topics. */
export function mapInterviewTopics(raw, unknown = new Set()) {
  const out = [];
  for (const t of String(raw || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const mapped = TOPIC_ALIASES[t] ?? t;
    if (!CANONICAL.has(mapped)) unknown.add(t);
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}
