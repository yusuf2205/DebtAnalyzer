-- Двусторонняя синхронизация с Google Sheets
ALTER TABLE "GoogleCredential" ADD COLUMN "canWrite" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "GoogleSource" ADD COLUMN "liveSync" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "GoogleSource" ADD COLUMN "writeBack" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "GoogleSource" ADD COLUMN "writePaid" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "SheetChange" (
    "id" BIGSERIAL NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceId" TEXT NOT NULL,
    "contractId" TEXT,
    "rowNumber" INTEGER,
    "supplierName" TEXT,
    "contractNo" TEXT,
    "kind" TEXT NOT NULL,
    "field" TEXT,
    "fromValue" TEXT,
    "toValue" TEXT,
    "note" TEXT,
    "seenAt" TIMESTAMP(3),
    "seenById" TEXT,
    CONSTRAINT "SheetChange_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SheetChange_at_idx" ON "SheetChange"("at");
CREATE INDEX "SheetChange_contractId_idx" ON "SheetChange"("contractId");
CREATE INDEX "SheetChange_seenAt_idx" ON "SheetChange"("seenAt");
ALTER TABLE "GoogleSource" ADD COLUMN "lastPush" JSONB;
ALTER TABLE "GoogleSource" ADD COLUMN "writeBackAt" TIMESTAMP(3);
