-- Заявки на оплату, банковские выписки для сверки
CREATE TYPE "RequestStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED', 'PAID', 'CANCELLED');

CREATE TABLE "PaymentRequest" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "amount" DECIMAL(24,2) NOT NULL,
    "currency" "CurrencyCode" NOT NULL,
    "dueDate" DATE NOT NULL,
    "comment" TEXT,
    "status" "RequestStatus" NOT NULL DEFAULT 'REQUESTED',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "paidAt" TIMESTAMP(3),
    "paidById" TEXT,
    "paymentId" TEXT,
    "paidNote" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PaymentRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PaymentRequest_status_dueDate_idx" ON "PaymentRequest"("status", "dueDate");
CREATE INDEX "PaymentRequest_contractId_idx" ON "PaymentRequest"("contractId");
ALTER TABLE "PaymentRequest" ADD CONSTRAINT "PaymentRequest_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "BankStatement" (
    "id" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "accountNo" TEXT,
    "currency" "CurrencyCode" NOT NULL,
    "periodFrom" DATE,
    "periodTo" DATE,
    "uploadedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BankStatement_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "BankStatement_createdAt_idx" ON "BankStatement"("createdAt");

CREATE TABLE "BankLine" (
    "id" TEXT NOT NULL,
    "statementId" TEXT NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "amount" DECIMAL(24,2) NOT NULL,
    "currency" "CurrencyCode" NOT NULL,
    "counterparty" TEXT,
    "inn" TEXT,
    "purpose" TEXT,
    "docNo" TEXT,
    "supplierId" TEXT,
    "contractId" TEXT,
    "status" TEXT NOT NULL,
    "matchKind" TEXT,
    "paymentId" TEXT,
    "sheetChangeId" BIGINT,
    "note" TEXT,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    CONSTRAINT "BankLine_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BankLine_statementId_rowNumber_key" ON "BankLine"("statementId", "rowNumber");
CREATE INDEX "BankLine_fingerprint_idx" ON "BankLine"("fingerprint");
CREATE INDEX "BankLine_status_idx" ON "BankLine"("status");
CREATE INDEX "BankLine_contractId_idx" ON "BankLine"("contractId");
ALTER TABLE "BankLine" ADD CONSTRAINT "BankLine_statementId_fkey" FOREIGN KEY ("statementId") REFERENCES "BankStatement"("id") ON DELETE CASCADE ON UPDATE CASCADE;
