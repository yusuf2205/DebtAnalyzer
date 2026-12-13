-- Кто завёл договор (сайт или Telegram). Менеджер без права «Видит все договоры» видит только свои и договоры без исполнителя.
ALTER TABLE "Contract" ADD COLUMN "createdById" TEXT;
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "Contract_createdById_idx" ON "Contract"("createdById");

-- Уже созданные договоры: автор — из журнала аудита (contract.create на сайте и через бота)
UPDATE "Contract" c SET "createdById" = a."userId"
FROM (
  SELECT DISTINCT ON ("entityId") "entityId", "userId" FROM "AuditLog"
  WHERE "action" = 'contract.create' AND "entity" = 'Contract' AND "userId" IS NOT NULL
  ORDER BY "entityId", "id" ASC
) a
WHERE c."id" = a."entityId" AND EXISTS (SELECT 1 FROM "User" u WHERE u."id" = a."userId");

-- Новое право «Видит все договоры». Раньше все видели всё: сохраняем это для уже настроенных ролей
-- (переопределения встроенных ролей, кроме менеджера, и все настраиваемые роли). Менеджер теперь видит только свои.
UPDATE "RoleOverride" SET "permissions" = array_append("permissions", 'contracts.all')
WHERE "role" IN ('ADMIN', 'FINANCE', 'VIEWER') AND NOT ('contracts.all' = ANY("permissions"));
UPDATE "CustomRole" SET "permissions" = array_append("permissions", 'contracts.all')
WHERE NOT ('contracts.all' = ANY("permissions"));

-- Менеджеру не показываются отчёты, курсы валют, сверка, качество данных и импорт (и в настроенной суперадмином роли «Менеджер»)
UPDATE "RoleOverride" SET "permissions" = ARRAY(
  SELECT p FROM unnest("permissions") AS p
  WHERE p NOT IN ('contracts.all', 'reports.view', 'reports.export', 'fx.view', 'import.view', 'import.run', 'import.commit', 'reconciliation.view', 'reconciliation.resolve', 'sheets.changes')
) WHERE "role" = 'MANAGER';
