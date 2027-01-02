// The problem list must not make a reader wait for the database every time its
// short cache runs out. No database: the two queries it uses are replaced.
import test from "node:test";
import assert from "node:assert/strict";

process.env.CATALOG_CACHE_TTL_MS = "20";
const { default: prisma } = await import("../src/config/db.js");
const { listCatalogRows } = await import("../src/utils/problemResolver.js");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Asks again until the background refresh has arrived. */
async function grows(length) {
  for (let i = 0; i < 200; i += 1) {
    if ((await listCatalogRows()).length === length) return true;
    await wait(5);
  }
  return false;
}
const row = (n) => ({ id: `p${n}`, problemNumber: n, slug: `p-${n}`, title: `Problem ${n}`, tags: ["Array"], dsaTopic: null });
let loads = 0;
let load;
Object.defineProperty(prisma.problem, "findMany", { value: () => { loads += 1; return load(); }, configurable: true });
Object.defineProperty(prisma.submission, "groupBy", { value: async () => [], configurable: true });

test("an expired problem list is served at once and refreshed once in the background", async () => {
  load = async () => [row(1)];
  assert.equal((await Promise.all([listCatalogRows(), listCatalogRows()]))[0].length, 1);
  assert.equal(loads, 1, "the first readers share one load");

  await wait(30);
  let finish;
  load = () => new Promise((resolve) => { finish = resolve; });
  const [a, b] = await Promise.all([listCatalogRows(), listCatalogRows()]); // would hang if it waited
  assert.deepEqual([a.length, b.length, loads], [1, 1, 2]);
  load = async () => [row(1), row(2)];
  finish([row(1), row(2)]);
  assert.ok(await grows(2));
});

test("a failed refresh keeps the last list and is tried again", async () => {
  await wait(30);
  load = async () => { throw new Error("database is asleep"); };
  assert.equal((await listCatalogRows()).length, 2);
  load = async () => [row(1), row(2), row(3)];
  assert.ok(await grows(3));
});
