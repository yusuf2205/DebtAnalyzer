-- Связка устройств: «Мои устройства», вход по QR-коду, телефон как сканер, «продолжить с того места», общие черновики
ALTER TABLE "Session" ADD COLUMN "lastSeenAt" TIMESTAMP(3);

ALTER TABLE "PushSubscription" ADD COLUMN "sessionId" TEXT;
CREATE INDEX "PushSubscription_sessionId_idx" ON "PushSubscription"("sessionId");
ALTER TABLE "PushSubscription" ADD CONSTRAINT "PushSubscription_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "DeviceLink" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "secretHash" TEXT NOT NULL,
    "userId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requesterUa" TEXT,
    "requesterIp" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DeviceLink_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "DeviceLink_expiresAt_idx" ON "DeviceLink"("expiresAt");
ALTER TABLE "DeviceLink" ADD CONSTRAINT "DeviceLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "DeviceFile" (
    "id" TEXT NOT NULL,
    "linkId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DeviceFile_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "DeviceFile_linkId_idx" ON "DeviceFile"("linkId");
ALTER TABLE "DeviceFile" ADD CONSTRAINT "DeviceFile_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "DeviceLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "RecentPlace" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RecentPlace_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RecentPlace_sessionId_key" ON "RecentPlace"("sessionId");
CREATE INDEX "RecentPlace_userId_at_idx" ON "RecentPlace"("userId", "at");
ALTER TABLE "RecentPlace" ADD CONSTRAINT "RecentPlace_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RecentPlace" ADD CONSTRAINT "RecentPlace_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "Draft" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "device" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Draft_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Draft_userId_key_key" ON "Draft"("userId", "key");
ALTER TABLE "Draft" ADD CONSTRAINT "Draft_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
