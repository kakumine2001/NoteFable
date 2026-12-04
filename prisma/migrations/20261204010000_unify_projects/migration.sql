-- Expand phase (issue #330 Phase 1): unify Workspace NoteGroup and ChatProject.
-- Legacy NoteGroup and NotePage.groupId are intentionally kept until Phase 3 so
-- the old deployment running during build and any instant rollback remain safe.
--
-- Note: An earlier draft migration (20261204000000_unify_projects) ran on this PR's
-- Preview DB branch (never on production) before being replaced by this file (which
-- preserves explicit ChatProjectNote links for in-project pages). All DDL below uses
-- IF NOT EXISTS guards so `prisma migrate deploy` succeeds cleanly on both fresh /
-- production databases and the already-expanded Preview DB branch.

-- AlterTable
ALTER TABLE "ChatProject" ADD COLUMN IF NOT EXISTS "position" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "NotePage" ADD COLUMN IF NOT EXISTS "projectId" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ChatProject_userId_position_idx" ON "ChatProject"("userId", "position");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "NotePage_userId_projectId_idx" ON "NotePage"("userId", "projectId");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'NotePage_projectId_fkey'
      AND connamespace = current_schema()::regnamespace
  ) THEN
    ALTER TABLE "NotePage"
      ADD CONSTRAINT "NotePage_projectId_fkey"
      FOREIGN KEY ("projectId") REFERENCES "ChatProject"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Backfill Step 1: Give pre-existing ChatProject rows contiguous per-user positions
-- in their existing (createdAt ASC, id ASC) order. Idempotent: skips any user that
-- already has non-zero positions (e.g. if the backfill block is re-run or already ran).
WITH existing_ranked AS (
  SELECT
    cp."id",
    (ROW_NUMBER() OVER (PARTITION BY cp."userId" ORDER BY cp."createdAt" ASC, cp."id" ASC) - 1)::INTEGER AS pos
  FROM "ChatProject" cp
  WHERE NOT EXISTS (
    SELECT 1
    FROM "ChatProject" other
    WHERE other."userId" = cp."userId"
      AND other."position" <> 0
  )
)
UPDATE "ChatProject" cp
SET "position" = existing_ranked.pos
FROM existing_ranked
WHERE cp."id" = existing_ranked."id"
  AND cp."position" = 0
  AND existing_ranked.pos > 0;

-- Backfill Step 2: Create one unified ChatProject for each distinct
-- (userId, trimmed case-insensitive name) of NoteGroup that does not already have
-- a matching ChatProject for the same user.
-- - Several same-named groups for one user collapse into the canonical earliest group
--   ordered by (position ASC, createdAt ASC, id ASC).
-- - Reuse the canonical NoteGroup.id as ChatProject.id when unused so cached client IDs
--   stay valid; fall back to a deterministic hash ID only on global PK collision.
-- - Place newly converted groups right after that user's existing ChatProjects,
--   preserving their original Workspace ordering.
-- - Never enforce the 50-project creation cap during migration so no user data is lost.
WITH unmatched_groups AS (
  SELECT
    ng."id",
    ng."userId",
    btrim(ng."name", E' \t\r\n') AS clean_name,
    lower(btrim(ng."name", E' \t\r\n')) AS norm_name,
    ng."position",
    ng."createdAt",
    ROW_NUMBER() OVER (
      PARTITION BY ng."userId", lower(btrim(ng."name", E' \t\r\n'))
      ORDER BY ng."position" ASC, ng."createdAt" ASC, ng."id" ASC
    ) AS name_rank
  FROM "NoteGroup" ng
  WHERE NOT EXISTS (
    SELECT 1
    FROM "ChatProject" cp
    WHERE cp."userId" = ng."userId"
      AND lower(btrim(cp."name", E' \t\r\n')) = lower(btrim(ng."name", E' \t\r\n'))
  )
),
canonical_groups AS (
  SELECT
    ug."id",
    ug."userId",
    ug.clean_name,
    ug."position",
    ug."createdAt",
    ROW_NUMBER() OVER (
      PARTITION BY ug."userId"
      ORDER BY ug."position" ASC, ug."createdAt" ASC, ug."id" ASC
    )::INTEGER AS append_rank
  FROM unmatched_groups ug
  WHERE ug.name_rank = 1
),
base_positions AS (
  SELECT
    cp."userId",
    MAX(cp."position")::INTEGER AS max_pos
  FROM "ChatProject" cp
  GROUP BY cp."userId"
)
INSERT INTO "ChatProject" (
  "id",
  "userId",
  "name",
  "position",
  "description",
  "icon",
  "color",
  "pinned",
  "instructions",
  "createdAt",
  "updatedAt"
)
SELECT
  CASE
    WHEN NOT EXISTS (SELECT 1 FROM "ChatProject" existing WHERE existing."id" = cg."id")
      THEN cg."id"
    ELSE 'prj_' || substr(md5(cg."id" || ':' || cg."userId"), 1, 24)
  END AS "id",
  cg."userId",
  cg.clean_name,
  COALESCE(bp.max_pos, -1) + cg.append_rank,
  NULL,
  NULL,
  NULL,
  false,
  NULL,
  cg."createdAt",
  cg."createdAt"
FROM canonical_groups cg
LEFT JOIN base_positions bp ON bp."userId" = cg."userId"
ON CONFLICT ("id") DO NOTHING;

-- Backfill Step 3: Copy NotePage.groupId -> NotePage.projectId (including trashed pages
-- so restoring from Trash retains project membership). For every user and normalized name,
-- pick the oldest matching ChatProject (createdAt ASC, id ASC).
-- Explicit ChatProjectNote links are intentionally preserved even when the linked page
-- also lives inside the same project (a link guarantees priority in AI project context).
WITH target_project AS (
  SELECT DISTINCT ON (cp."userId", lower(btrim(cp."name", E' \t\r\n')))
    cp."userId",
    lower(btrim(cp."name", E' \t\r\n')) AS norm_name,
    cp."id" AS project_id
  FROM "ChatProject" cp
  ORDER BY cp."userId", lower(btrim(cp."name", E' \t\r\n')), cp."createdAt" ASC, cp."id" ASC
)
UPDATE "NotePage" np
SET "projectId" = tp.project_id
FROM "NoteGroup" ng
JOIN target_project tp
  ON tp."userId" = ng."userId"
 AND tp.norm_name = lower(btrim(ng."name", E' \t\r\n'))
WHERE np."groupId" = ng."id"
  AND np."userId" = ng."userId"
  AND np."projectId" IS NULL;
