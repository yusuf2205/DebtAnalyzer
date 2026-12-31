-- Личные напоминания в Telegram (по умолчанию включены)
ALTER TABLE "User" ADD COLUMN "botReminders" BOOLEAN NOT NULL DEFAULT true;

-- Комментарии к договорам
CREATE TABLE "ContractComment" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),
    CONSTRAINT "ContractComment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ContractComment_contractId_createdAt_idx" ON "ContractComment"("contractId", "createdAt");
ALTER TABLE "ContractComment" ADD CONSTRAINT "ContractComment_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ContractComment" ADD CONSTRAINT "ContractComment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
