-- Несколько договоров в одной служебной записке; копии документов договоров в Google Drive; ссылка на строку Google Таблицы
CREATE TABLE "PaymentMemoLine" (
    "id" TEXT NOT NULL,
    "memoId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "contractId" TEXT NOT NULL,
    "amount" DECIMAL(24,2) NOT NULL,
    "currency" "CurrencyCode" NOT NULL,
    "percent" DECIMAL(7,2) NOT NULL,
    "stage" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "orderNo" TEXT,
    "requestId" TEXT,
    "documentId" TEXT,
    "extracted" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PaymentMemoLine_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PaymentMemoLine_requestId_key" ON "PaymentMemoLine"("requestId");
CREATE UNIQUE INDEX "PaymentMemoLine_memoId_position_key" ON "PaymentMemoLine"("memoId", "position");
CREATE INDEX "PaymentMemoLine_contractId_idx" ON "PaymentMemoLine"("contractId");
ALTER TABLE "PaymentMemoLine" ADD CONSTRAINT "PaymentMemoLine_memoId_fkey" FOREIGN KEY ("memoId") REFERENCES "PaymentMemo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentMemoLine" ADD CONSTRAINT "PaymentMemoLine_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ContractDocument" ADD COLUMN "driveFileId" TEXT;
ALTER TABLE "ContractDocument" ADD COLUMN "driveAt" TIMESTAMP(3);
ALTER TABLE "ContractDocument" ADD COLUMN "driveClaimAt" TIMESTAMP(3);
ALTER TABLE "ContractDocument" ADD COLUMN "driveError" TEXT;

ALTER TABLE "GoogleSource" ADD COLUMN "sheetGid" TEXT;
