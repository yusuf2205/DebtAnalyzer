-- Регистрация сотрудников через Telegram: заявки на доступ; пароль для сайта у таких пользователей задаётся позже
ALTER TABLE "User" ADD COLUMN "sitePasswordSet" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "AccessRequest" (
    "id" TEXT NOT NULL,
    "telegramUserId" BIGINT NOT NULL,
    "chatId" BIGINT NOT NULL,
    "username" TEXT,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "note" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "roleKey" TEXT,
    "userId" TEXT,
    "rejectReason" TEXT,
    CONSTRAINT "AccessRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AccessRequest_telegramUserId_status_idx" ON "AccessRequest"("telegramUserId", "status");
CREATE INDEX "AccessRequest_status_createdAt_idx" ON "AccessRequest"("status", "createdAt");
-- Не больше одной ожидающей заявки от одного Telegram
CREATE UNIQUE INDEX "AccessRequest_one_pending" ON "AccessRequest"("telegramUserId") WHERE "status" = 'PENDING';
