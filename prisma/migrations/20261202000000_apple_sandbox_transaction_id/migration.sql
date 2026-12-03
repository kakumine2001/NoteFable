ALTER TABLE "User" ADD COLUMN "appleSandboxOriginalTransactionId" TEXT;
CREATE UNIQUE INDEX "User_appleSandboxOriginalTransactionId_key" ON "User"("appleSandboxOriginalTransactionId");
