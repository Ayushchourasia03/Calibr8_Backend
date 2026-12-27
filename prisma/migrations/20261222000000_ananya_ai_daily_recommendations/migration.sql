BEGIN;

ALTER TABLE "user_topics"
  ADD COLUMN IF NOT EXISTS "rating" INTEGER NOT NULL DEFAULT 800,
  ADD COLUMN IF NOT EXISTS "solves" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "user_topics" ALTER COLUMN "level" SET DEFAULT 'Easy';

ALTER TABLE "problems"
  ADD COLUMN IF NOT EXISTS "summary" TEXT,
  ADD COLUMN IF NOT EXISTS "isPublished" BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS "dsaTopicId" TEXT;
CREATE INDEX IF NOT EXISTS "problems_dsaTopicId_difficulty_idx"
  ON "problems"("dsaTopicId", "difficulty");

ALTER TABLE "submissions"
  ADD COLUMN IF NOT EXISTS "mode" TEXT NOT NULL DEFAULT 'relaxed';
CREATE INDEX IF NOT EXISTS "submissions_userId_problemId_idx"
  ON "submissions"("userId", "problemId");

CREATE TABLE IF NOT EXISTS "dsa_topics" (
  "id" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "order" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "dsa_topics_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "dsa_topics_slug_key" ON "dsa_topics"("slug");

INSERT INTO "dsa_topics" ("id", "slug", "name", "order") VALUES
  ('ananya-topic-array', 'array', 'Array', 1),
  ('ananya-topic-string', 'string', 'String', 2),
  ('ananya-topic-recursion', 'recursion', 'Recursion', 3),
  ('ananya-topic-graph', 'graph', 'Graph', 4),
  ('ananya-topic-sliding-window', 'sliding-window', 'Sliding Window', 5),
  ('ananya-topic-dynamic-programming', 'dynamic-programming', 'Dynamic Programming', 6),
  ('ananya-topic-linked-list', 'linked-list', 'Linked List', 7),
  ('ananya-topic-stack', 'stack', 'Stack', 8),
  ('ananya-topic-tree', 'tree', 'Tree', 9)
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "dsa_topics" ("id", "slug", "name", "order")
SELECT
  'ananya-topic-' || tag_slug,
  tag_slug,
  INITCAP(REPLACE(tag_slug, '-', ' ')),
  0
FROM (
  SELECT DISTINCT
    REGEXP_REPLACE(
      TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER(BTRIM("tags"[1])), '[^a-z0-9]+', '-', 'g')),
      '^(graph|tree)s$', '\1'
    ) AS tag_slug
  FROM "problems"
  WHERE COALESCE(CARDINALITY("tags"), 0) > 0
) AS primary_tags
WHERE tag_slug <> ''
ON CONFLICT ("slug") DO NOTHING;

UPDATE "problems" AS p
SET "dsaTopicId" = d."id"
FROM "dsa_topics" AS d
WHERE p."dsaTopicId" IS NULL
  AND COALESCE(CARDINALITY(p."tags"), 0) > 0
  AND d."slug" = REGEXP_REPLACE(
    TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER(BTRIM(p."tags"[1])), '[^a-z0-9]+', '-', 'g')),
    '^(graph|tree)s$', '\1'
  );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'problems_dsaTopicId_fkey'
      AND conrelid = 'problems'::regclass
  ) THEN
    ALTER TABLE "problems"
      ADD CONSTRAINT "problems_dsaTopicId_fkey"
      FOREIGN KEY ("dsaTopicId") REFERENCES "dsa_topics"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
DECLARE
  topic_row RECORD;
  candidate_id TEXT;
  topic_id TEXT;
BEGIN
  FOR topic_row IN
    SELECT * FROM (VALUES
      ('array', 'array'),
      ('string', 'string'),
      ('recursion', 'recursion'),
      ('graph', 'graph'),
      ('sliding-window', 'sliding-window'),
      ('dynamic-programming', 'dynamic-programming'),
      ('linked-list', 'linked-list'),
      ('stack', 'stack'),
      ('tree', 'tree')
    ) AS aliases(canonical_slug, tag_slug)
  LOOP
    -- An empty database has no problems to assign yet (they are seeded afterwards).
    IF EXISTS (SELECT 1 FROM "problems") AND NOT EXISTS (
      SELECT 1
      FROM "problems" p
      JOIN "dsa_topics" d ON d."id" = p."dsaTopicId"
      WHERE d."slug" = topic_row.canonical_slug
        AND p."isPublished" = TRUE
    ) THEN
      SELECT d."id" INTO topic_id
      FROM "dsa_topics" d
      WHERE d."slug" = topic_row.canonical_slug;

      SELECT p."id" INTO candidate_id
      FROM "problems" p
      WHERE p."isPublished" = TRUE
        AND NOT EXISTS (
          SELECT 1
          FROM "dsa_topics" assigned_topic
          WHERE assigned_topic."id" = p."dsaTopicId"
            AND assigned_topic."slug" IN (
              'array', 'string', 'recursion', 'graph', 'sliding-window',
              'dynamic-programming', 'linked-list', 'stack', 'tree'
            )
        )
        AND (
          (topic_row.tag_slug = 'recursion' AND EXISTS (
            SELECT 1 FROM UNNEST(p."tags") AS tag_values(value) WHERE LOWER(tag_values.value) = 'recursion'
          ))
          OR
          (topic_row.tag_slug <> 'recursion' AND EXISTS (
            SELECT 1
            FROM UNNEST(p."tags") AS tag_values(value)
            WHERE TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER(BTRIM(tag_values.value)), '[^a-z0-9]+', '-', 'g')) IN (topic_row.tag_slug, topic_row.tag_slug || 's')
          ))
        )
      ORDER BY p."problemNumber"
      LIMIT 1;

      IF candidate_id IS NULL THEN
        RAISE EXCEPTION 'No published problem found for required DSA topic %', topic_row.canonical_slug;
      END IF;

      UPDATE "problems" SET "dsaTopicId" = topic_id WHERE "id" = candidate_id;
      candidate_id := NULL;
      topic_id := NULL;
    END IF;
  END LOOP;
END $$;

ALTER TABLE "user_topics" DROP CONSTRAINT IF EXISTS "user_topics_topicId_fkey";

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "user_topics" ut
    LEFT JOIN "topics" t ON t."id" = ut."topicId"
    LEFT JOIN "dsa_topics" d ON d."slug" = CASE t."slug"
      WHEN 'dsa-arrays' THEN 'array'
      WHEN 'dsa-strings' THEN 'string'
      WHEN 'dsa-recursion' THEN 'recursion'
      WHEN 'dsa-graphs' THEN 'graph'
      WHEN 'dsa-sliding-window' THEN 'sliding-window'
      WHEN 'dsa-dp' THEN 'dynamic-programming'
      WHEN 'dsa-graphs-dp' THEN 'dynamic-programming'
      WHEN 'dsa-linked-list' THEN 'linked-list'
      WHEN 'dsa-stack-queue' THEN 'stack'
      WHEN 'dsa-trees' THEN 'tree'
      ELSE NULL
    END
    WHERE d."id" IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot map every existing UserTopic to a DsaTopic; review user_topics and topic aliases before applying this migration';
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "user_topics"
    WHERE LOWER(BTRIM("level")) NOT IN ('easy', 'beginner', 'medium', 'mid', 'intermediate', 'hard', 'advanced')
  ) THEN
    RAISE EXCEPTION 'Unrecognized UserTopic.level value; normalize it before applying this migration';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "problems"
    WHERE LOWER(BTRIM("difficulty")) NOT IN ('easy', 'beginner', 'medium', 'mid', 'intermediate', 'hard', 'advanced')
  ) THEN
    RAISE EXCEPTION 'Unrecognized Problem.difficulty value; normalize it before applying this migration';
  END IF;
END $$;

UPDATE "user_topics"
SET "level" = CASE LOWER(BTRIM("level"))
  WHEN 'easy' THEN 'Easy'
  WHEN 'beginner' THEN 'Easy'
  WHEN 'medium' THEN 'Medium'
  WHEN 'mid' THEN 'Medium'
  WHEN 'intermediate' THEN 'Medium'
  WHEN 'hard' THEN 'Hard'
  WHEN 'advanced' THEN 'Hard'
END;

UPDATE "problems"
SET "difficulty" = CASE LOWER(BTRIM("difficulty"))
  WHEN 'easy' THEN 'Easy'
  WHEN 'beginner' THEN 'Easy'
  WHEN 'medium' THEN 'Medium'
  WHEN 'mid' THEN 'Medium'
  WHEN 'intermediate' THEN 'Medium'
  WHEN 'hard' THEN 'Hard'
  WHEN 'advanced' THEN 'Hard'
END;

UPDATE "user_topics"
SET "rating" = CASE "level"
  WHEN 'Easy' THEN 800
  WHEN 'Medium' THEN 1200
  WHEN 'Hard' THEN 1600
END
WHERE "solves" = 0 AND "rating" = 800;

CREATE TEMP TABLE "_ananya_user_topics" ON COMMIT DROP AS
SELECT
  MIN(ut."id") AS "keepId",
  ut."userId",
  d."id" AS "topicId",
  CASE MAX(CASE ut."level" WHEN 'Easy' THEN 1 WHEN 'Medium' THEN 2 WHEN 'Hard' THEN 3 END)
    WHEN 1 THEN 'Easy'
    WHEN 2 THEN 'Medium'
    WHEN 3 THEN 'Hard'
  END AS "level",
  MAX(ut."rating") AS "rating",
  SUM(ut."solves")::INTEGER AS "solves"
FROM "user_topics" ut
JOIN "topics" t ON t."id" = ut."topicId"
JOIN "dsa_topics" d ON d."slug" = CASE t."slug"
  WHEN 'dsa-arrays' THEN 'array'
  WHEN 'dsa-strings' THEN 'string'
  WHEN 'dsa-recursion' THEN 'recursion'
  WHEN 'dsa-graphs' THEN 'graph'
  WHEN 'dsa-sliding-window' THEN 'sliding-window'
  WHEN 'dsa-dp' THEN 'dynamic-programming'
  WHEN 'dsa-graphs-dp' THEN 'dynamic-programming'
  WHEN 'dsa-linked-list' THEN 'linked-list'
  WHEN 'dsa-stack-queue' THEN 'stack'
  WHEN 'dsa-trees' THEN 'tree'
  ELSE NULL
END
GROUP BY ut."userId", d."id";

DELETE FROM "user_topics" ut
USING "_ananya_user_topics" merged, "topics" t, "dsa_topics" d
WHERE ut."userId" = merged."userId"
  AND ut."id" <> merged."keepId"
  AND t."id" = ut."topicId"
  AND d."id" = merged."topicId"
  AND d."slug" = CASE t."slug"
    WHEN 'dsa-arrays' THEN 'array'
    WHEN 'dsa-strings' THEN 'string'
    WHEN 'dsa-recursion' THEN 'recursion'
    WHEN 'dsa-graphs' THEN 'graph'
    WHEN 'dsa-sliding-window' THEN 'sliding-window'
    WHEN 'dsa-dp' THEN 'dynamic-programming'
    WHEN 'dsa-graphs-dp' THEN 'dynamic-programming'
    WHEN 'dsa-linked-list' THEN 'linked-list'
    WHEN 'dsa-stack-queue' THEN 'stack'
    WHEN 'dsa-trees' THEN 'tree'
    ELSE NULL
  END;

UPDATE "user_topics" ut
SET
  "topicId" = merged."topicId",
  "level" = merged."level",
  "rating" = merged."rating",
  "solves" = merged."solves"
FROM "_ananya_user_topics" merged
WHERE ut."id" = merged."keepId";

ALTER TABLE "user_topics"
  ADD CONSTRAINT "user_topics_topicId_fkey"
  FOREIGN KEY ("topicId") REFERENCES "dsa_topics"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "ai_recommendations" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "istDate" TEXT NOT NULL,
  "problemId" TEXT NOT NULL,
  "reason" TEXT,
  "source" TEXT NOT NULL DEFAULT 'ai',
  "modelUsed" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_recommendations_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ai_recommendations_userId_istDate_key"
  ON "ai_recommendations"("userId", "istDate");
ALTER TABLE "ai_recommendations"
  ADD CONSTRAINT "ai_recommendations_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_recommendations"
  ADD CONSTRAINT "ai_recommendations_problemId_fkey"
  FOREIGN KEY ("problemId") REFERENCES "problems"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "ai_call_logs" (
  "id" TEXT NOT NULL,
  "userId" TEXT,
  "istDate" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "ok" BOOLEAN NOT NULL,
  "attempt" INTEGER NOT NULL DEFAULT 1,
  "latencyMs" INTEGER,
  "inputTokens" INTEGER,
  "outputTokens" INTEGER,
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_call_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ai_call_logs_istDate_idx" ON "ai_call_logs"("istDate");
CREATE INDEX IF NOT EXISTS "ai_call_logs_userId_istDate_idx"
  ON "ai_call_logs"("userId", "istDate");
ALTER TABLE "ai_call_logs"
  ADD CONSTRAINT "ai_call_logs_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
