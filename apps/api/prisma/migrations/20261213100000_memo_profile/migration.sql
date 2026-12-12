-- Служебные записки: у каждого сотрудника своя нумерация и свои ФИО/телефон в поле «Ответственный»
ALTER TABLE "User" ADD COLUMN "memoName" TEXT;
ALTER TABLE "User" ADD COLUMN "workPhone" TEXT;
ALTER TABLE "User" ADD COLUMN "memoPrefix" TEXT;
ALTER TABLE "User" ADD COLUMN "memoNextSeq" INTEGER;
DROP INDEX IF EXISTS "PaymentMemo_seq_key";
CREATE INDEX "PaymentMemo_createdById_idx" ON "PaymentMemo"("createdById");
