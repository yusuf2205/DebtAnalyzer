-- Качество данных: ручная валюта для строк реестра, отметки «разобрано», отмена изменений из таблицы, ключ мгновенного уведомления от таблицы
ALTER TABLE "SheetChange" ADD COLUMN "revertedAt" TIMESTAMP(3), ADD COLUMN "revertedById" TEXT, ADD COLUMN "resolution" TEXT;
ALTER TABLE "GoogleSource" ADD COLUMN "hookTokenHash" TEXT;
CREATE UNIQUE INDEX "GoogleSource_hookTokenHash_key" ON "GoogleSource"("hookTokenHash");

CREATE TABLE "CurrencyFix" (
    "identityKey" TEXT NOT NULL,
    "currency" "CurrencyCode" NOT NULL,
    "sheetName" TEXT,
    "rowNumber" INTEGER,
    "setById" TEXT NOT NULL,
    "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CurrencyFix_pkey" PRIMARY KEY ("identityKey")
);

CREATE TABLE "DataIssueAck" (
    "id" TEXT NOT NULL,
    "identityKey" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "note" TEXT,
    "byId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DataIssueAck_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DataIssueAck_identityKey_code_key" ON "DataIssueAck"("identityKey", "code");
