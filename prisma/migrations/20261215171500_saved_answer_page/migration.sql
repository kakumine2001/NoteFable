-- CreateTable
CREATE TABLE "SavedAnswerPage" (
    "messageId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,

    CONSTRAINT "SavedAnswerPage_pkey" PRIMARY KEY ("messageId")
);

-- CreateIndex
CREATE UNIQUE INDEX "SavedAnswerPage_pageId_key" ON "SavedAnswerPage"("pageId");

-- AddForeignKey
ALTER TABLE "SavedAnswerPage" ADD CONSTRAINT "SavedAnswerPage_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedAnswerPage" ADD CONSTRAINT "SavedAnswerPage_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "NotePage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
