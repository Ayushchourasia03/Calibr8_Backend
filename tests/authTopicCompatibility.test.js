import test from "node:test";
import assert from "node:assert/strict";
import { loadAuthUserTopics } from "../src/controllers/auth.controller.js";

test("auth topic loading uses migration-compatible columns and resolves legacy and canonical topics", async () => {
  const database = {
    userTopic: {
      findMany: async (args) => {
        assert.deepEqual(args.select, {
          id: true,
          userId: true,
          topicId: true,
          level: true,
        });
        return [
          { id: "legacy-association", userId: "user-1", topicId: "legacy-topic", level: "medium" },
          { id: "canonical-association", userId: "user-1", topicId: "dsa-topic", level: "Hard" },
        ];
      },
    },
    topic: {
      findMany: async () => [
        { id: "legacy-topic", slug: "dsa-arrays", name: "DSA - Arrays", category: "DSA" },
      ],
    },
    dsaTopic: {
      findMany: async () => [
        { id: "dsa-topic", slug: "array", name: "Array" },
      ],
    },
  };

  const topics = await loadAuthUserTopics("user-1", database);
  assert.equal(topics[0].topic.slug, "dsa-arrays");
  assert.equal(topics[1].topic.slug, "array");
});
