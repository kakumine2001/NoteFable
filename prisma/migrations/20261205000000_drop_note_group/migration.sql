-- Contract phase (issue #330 Phase 3): drop legacy NoteGroup table and NotePage.groupId column.
-- Irreversible: once applied, production cannot be rolled back to deployments prior to #330 Phase 1
-- (20261204010000_unify_projects).

-- DropForeignKey
ALTER TABLE "NotePage" DROP CONSTRAINT IF EXISTS "NotePage_groupId_fkey";

-- DropIndex
DROP INDEX IF EXISTS "NotePage_userId_groupId_idx";

-- AlterTable
ALTER TABLE "NotePage" DROP COLUMN IF EXISTS "groupId";

-- DropTable
DROP TABLE IF EXISTS "NoteGroup";
