-- Cedar is the system of record for contributors; Qomon holds a read-only
-- copy (#159). A contributor is saved in Cedar first and then copied to the
-- party Qomon space; nothing in Qomon changes the Cedar record. This table
-- tracks whether Qomon has caught up with each contributor. It is
-- operational state, so it is not a guarded table.

-- CreateEnum
CREATE TYPE "QomonCopyState" AS ENUM ('PENDING', 'SENT', 'FAILED');

-- CreateTable
CREATE TABLE "contact_qomon_copy" (
    "contactId" TEXT NOT NULL,
    "state" "QomonCopyState" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lastAttemptAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contact_qomon_copy_pkey" PRIMARY KEY ("contactId")
);

-- CreateIndex
CREATE INDEX "contact_qomon_copy_state_idx" ON "contact_qomon_copy"("state");

-- AddForeignKey
ALTER TABLE "contact_qomon_copy" ADD CONSTRAINT "contact_qomon_copy_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contact"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill: a contact already linked to Qomon was copied there; any other
-- live contact is waiting for its first copy, which goes once Qomon is
-- enabled.
INSERT INTO "contact_qomon_copy" ("contactId", "state", "sentAt", "updatedAt")
SELECT "id",
       CASE WHEN "qomonContactId" IS NULL THEN 'PENDING'::"QomonCopyState" ELSE 'SENT'::"QomonCopyState" END,
       CASE WHEN "qomonContactId" IS NULL THEN NULL ELSE COALESCE("lastSyncedAt", "updatedAt") END,
       CURRENT_TIMESTAMP
FROM "contact"
WHERE "mergedIntoId" IS NULL;
