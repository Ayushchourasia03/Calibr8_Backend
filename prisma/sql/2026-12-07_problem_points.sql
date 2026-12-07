-- Per-problem score. Edit problems.points to change what a first solve awards.
-- Runs once: a second run fails on ADD COLUMN and changes nothing.
BEGIN;

ALTER TABLE "problems" ADD COLUMN "points" INTEGER NOT NULL DEFAULT 10;

UPDATE "problems" SET "points" = CASE lower("difficulty")
  WHEN 'medium' THEN 15
  WHEN 'hard' THEN 25
  ELSE 10
END;

COMMIT;
