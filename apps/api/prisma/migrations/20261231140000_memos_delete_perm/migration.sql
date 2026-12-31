-- Новое право «Удаление отменённых служебных записок»: по умолчанию у администратора — добавляем и в вручную настроенные права роли ADMIN
UPDATE "RoleOverride" SET "permissions" = array_append("permissions", 'memos.delete'), "updatedAt" = NOW()
WHERE "role" = 'ADMIN' AND NOT ('memos.delete' = ANY("permissions"));
