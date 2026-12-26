-- Доп. соглашения к договорам и спецификациям: меняют сумму договора, цепочка изменений видна в карточке
CREATE TABLE "ContractAmendment" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "number" TEXT,
    "date" DATE,
    "amountBefore" DECIMAL(24,2) NOT NULL,
    "amountAfter" DECIMAL(24,2) NOT NULL,
    "note" TEXT,
    "documentId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    CONSTRAINT "ContractAmendment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ContractAmendment_contractId_idx" ON "ContractAmendment"("contractId");
ALTER TABLE "ContractAmendment" ADD CONSTRAINT "ContractAmendment_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE CASCADE ON UPDATE CASCADE;
