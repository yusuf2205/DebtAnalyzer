-- Служебные записки на оплату, бот документов (Telegram), график оплаты договора
ALTER TABLE "Contract" ADD COLUMN "paymentTerms" JSONB;

CREATE TYPE "MemoStatus" AS ENUM ('ACTIVE', 'CANCELLED');

CREATE TABLE "PaymentMemo" (
    "id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "number" TEXT NOT NULL,
    "memoDate" DATE NOT NULL,
    "contractId" TEXT NOT NULL,
    "amount" DECIMAL(24,2) NOT NULL,
    "currency" "CurrencyCode" NOT NULL,
    "percent" DECIMAL(7,2) NOT NULL,
    "stage" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "orderNo" TEXT,
    "responsible" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "viewToken" TEXT NOT NULL,
    "status" "MemoStatus" NOT NULL DEFAULT 'ACTIVE',
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "requestId" TEXT,
    "documentId" TEXT,
    "source" TEXT NOT NULL,
    "extracted" JSONB,
    CONSTRAINT "PaymentMemo_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PaymentMemo_seq_key" ON "PaymentMemo"("seq");
CREATE UNIQUE INDEX "PaymentMemo_number_key" ON "PaymentMemo"("number");
CREATE UNIQUE INDEX "PaymentMemo_viewToken_key" ON "PaymentMemo"("viewToken");
CREATE UNIQUE INDEX "PaymentMemo_requestId_key" ON "PaymentMemo"("requestId");
CREATE INDEX "PaymentMemo_contractId_idx" ON "PaymentMemo"("contractId");
CREATE INDEX "PaymentMemo_createdAt_idx" ON "PaymentMemo"("createdAt");
ALTER TABLE "PaymentMemo" ADD CONSTRAINT "PaymentMemo_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "TelegramLink" (
    "telegramUserId" BIGINT NOT NULL,
    "chatId" BIGINT NOT NULL,
    "userId" TEXT NOT NULL,
    "username" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TelegramLink_pkey" PRIMARY KEY ("telegramUserId")
);
CREATE INDEX "TelegramLink_userId_idx" ON "TelegramLink"("userId");

CREATE TABLE "BotLinkCode" (
    "code" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BotLinkCode_pkey" PRIMARY KEY ("code")
);

CREATE TABLE "BotChat" (
    "chatId" BIGINT NOT NULL,
    "state" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BotChat_pkey" PRIMARY KEY ("chatId")
);
