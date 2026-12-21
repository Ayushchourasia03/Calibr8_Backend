import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import prisma from "../src/config/db.js";
import { TOPIC_ALIASES, canonicalTopic } from "../src/config/topicAliases.js";
import { TOPIC_CATALOG } from "../src/data/topicCatalog.js";

test("every DSA learner-catalog alias has a published DsaTopic problem", async () => {
  try {
    const learnerTopics = TOPIC_CATALOG.filter((topic) => topic.category === "DSA");
    const canonicalSlugs = learnerTopics.map(({ slug }) => canonicalTopic(slug));
    assert.ok(learnerTopics.every(({ slug }) => Object.hasOwn(TOPIC_ALIASES, slug)));

    const topics = await prisma.dsaTopic.findMany({
      where: { slug: { in: canonicalSlugs } },
      select: {
        slug: true,
        problems: {
          where: { isPublished: true },
          take: 1,
          select: { id: true },
        },
      },
    });
    const bySlug = new Map(topics.map((topic) => [topic.slug, topic]));
    const missing = canonicalSlugs.filter((slug) => !bySlug.get(slug)?.problems.length);
    assert.deepEqual(missing, []);
  } finally {
    await prisma.$disconnect();
  }
});
