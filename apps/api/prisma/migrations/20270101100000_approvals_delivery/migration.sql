-- Отметка о поставке товара по договору
ALTER TABLE "Contract" ADD COLUMN "deliveredAt" TIMESTAMP(3);
ALTER TABLE "Contract" ADD COLUMN "deliveredById" TEXT;
ALTER TABLE "Contract" ADD COLUMN "deliveryNote" TEXT;

-- Электронное согласование служебных записок
CREATE TABLE "MemoApproval" (
    "id" TEXT NOT NULL,
    "memoId" TEXT NOT NULL,
    "step" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MemoApproval_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MemoApproval_memoId_step_key" ON "MemoApproval"("memoId", "step");
CREATE INDEX "MemoApproval_status_idx" ON "MemoApproval"("status");
ALTER TABLE "MemoApproval" ADD CONSTRAINT "MemoApproval_memoId_fkey" FOREIGN KEY ("memoId") REFERENCES "PaymentMemo"("id") ON DELETE CASCADE ON UPDATE CASCADE;
