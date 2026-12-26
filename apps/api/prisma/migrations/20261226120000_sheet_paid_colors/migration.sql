-- Окраска строк договоров в Google Таблице по оплате (зелёная — оплачен, жёлтая — частично)
ALTER TABLE "GoogleSource" ADD COLUMN "paidColors" JSONB;
