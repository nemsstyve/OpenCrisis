BEGIN;

-- CreateEnum
CREATE TYPE "OutboxEventType" AS ENUM ('INCIDENT_CREATED', 'INCIDENT_STATUS_CHANGED', 'TIMELINE_EVENT_ADDED', 'LOG_ENTRY_ADDED', 'LOG_ENTRY_UPDATED', 'DOCUMENT_UPLOADED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'PUBLISHED', 'FAILED');

-- CreateEnum
CREATE TYPE "OutboxErrorCode" AS ENUM ('TRANSPORT_UNAVAILABLE', 'PUBLICATION_FAILED', 'RESOURCE_UNAVAILABLE', 'RESOURCE_SCOPE_INVALID', 'INVALID_EVENT', 'INTERNAL_ERROR');

-- CreateTable
CREATE TABLE "EventOutbox" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "incidentId" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "eventType" "OutboxEventType" NOT NULL,
    "cell" "Cell",
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "lastErrorCode" "OutboxErrorCode",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EventOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EventOutbox_status_availableAt_createdAt_idx" ON "EventOutbox"("status", "availableAt", "createdAt");

-- CreateIndex
CREATE INDEX "EventOutbox_status_leaseUntil_idx" ON "EventOutbox"("status", "leaseUntil");

-- CreateIndex
CREATE INDEX "EventOutbox_tenantId_status_createdAt_idx" ON "EventOutbox"("tenantId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "EventOutbox_tenantId_incidentId_createdAt_idx" ON "EventOutbox"("tenantId", "incidentId", "createdAt");

-- CreateIndex
CREATE INDEX "EventOutbox_tenantId_eventType_resourceId_idx" ON "EventOutbox"("tenantId", "eventType", "resourceId");

-- CreateIndex
CREATE UNIQUE INDEX "Incident_id_tenantId_key" ON "Incident"("id", "tenantId");

-- AddForeignKey
ALTER TABLE "EventOutbox" ADD CONSTRAINT "EventOutbox_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "EventOutbox" ADD CONSTRAINT "EventOutbox_incidentId_tenantId_fkey" FOREIGN KEY ("incidentId", "tenantId") REFERENCES "Incident"("id", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- SEC-EVT-02 : invariants structurels.

ALTER TABLE "EventOutbox"
ADD CONSTRAINT "EventOutbox_attempts_check"
CHECK ("attempts" >= 0);

ALTER TABLE "EventOutbox"
ADD CONSTRAINT "EventOutbox_schemaVersion_check"
CHECK ("schemaVersion" > 0);

ALTER TABLE "EventOutbox"
ADD CONSTRAINT "EventOutbox_cell_check"
CHECK (
    (
        "eventType" IN (
            'LOG_ENTRY_ADDED',
            'LOG_ENTRY_UPDATED'
        )
        AND "cell" IS NOT NULL
    )
    OR
    (
        "eventType" NOT IN (
            'LOG_ENTRY_ADDED',
            'LOG_ENTRY_UPDATED'
        )
        AND "cell" IS NULL
    )
);

ALTER TABLE "EventOutbox"
ADD CONSTRAINT "EventOutbox_resourceId_check"
CHECK (
    "eventType" NOT IN (
        'INCIDENT_CREATED',
        'INCIDENT_STATUS_CHANGED'
    )
    OR "resourceId" = "incidentId"
);

ALTER TABLE "EventOutbox"
ADD CONSTRAINT "EventOutbox_lease_check"
CHECK (
    (
        "status" = 'PROCESSING'
        AND "leaseToken" IS NOT NULL
        AND length(btrim("leaseToken")) > 0
        AND "leaseUntil" IS NOT NULL
    )
    OR
    (
        "status" <> 'PROCESSING'
        AND "leaseToken" IS NULL
        AND "leaseUntil" IS NULL
    )
);

ALTER TABLE "EventOutbox"
ADD CONSTRAINT "EventOutbox_publishedAt_check"
CHECK (
    (
        "status" = 'PUBLISHED'
        AND "publishedAt" IS NOT NULL
    )
    OR
    (
        "status" <> 'PUBLISHED'
        AND "publishedAt" IS NULL
    )
);

ALTER TABLE "EventOutbox"
ADD CONSTRAINT "EventOutbox_failedError_check"
CHECK (
    "status" <> 'FAILED'
    OR "lastErrorCode" IS NOT NULL
);

ALTER TABLE "EventOutbox"
ADD CONSTRAINT "EventOutbox_identifiers_check"
CHECK (
    length(btrim("id")) > 0
    AND length(btrim("tenantId")) > 0
    AND length(btrim("incidentId")) > 0
    AND length(btrim("resourceId")) > 0
);

COMMIT;
