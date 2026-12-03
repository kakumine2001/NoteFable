-- AlterEnum
ALTER TYPE "StoredFileKind" ADD VALUE 'PROJECT_FILE';

-- AlterTable
ALTER TABLE "ChatProject"
ADD COLUMN     "description" TEXT,
ADD COLUMN     "icon" TEXT,
ADD COLUMN     "color" TEXT,
ADD COLUMN     "pinned" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "ChatProjectFile" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "extractedText" TEXT,
    "storagePath" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatProjectFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ChatProjectFile_projectId_position_idx" ON "ChatProjectFile"("projectId", "position");

-- CreateIndex
CREATE INDEX "ChatProjectFile_storagePath_idx" ON "ChatProjectFile"("storagePath");

-- AddForeignKey
ALTER TABLE "ChatProjectFile" ADD CONSTRAINT "ChatProjectFile_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "ChatProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
