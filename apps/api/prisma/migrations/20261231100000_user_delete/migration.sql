-- Удаление пользователей администратором (мягкое: имя остаётся в истории)
ALTER TABLE "User" ADD COLUMN "deletedAt" TIMESTAMP(3);

-- Удаление договоров теперь по умолчанию есть и у администратора: если права роли ADMIN были настроены вручную — добавляем и его
UPDATE "RoleOverride" SET "permissions" = array_append("permissions", 'contracts.delete'), "updatedAt" = NOW()
WHERE "role" = 'ADMIN' AND NOT ('contracts.delete' = ANY("permissions"));
