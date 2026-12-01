-- Notice of Cancellation (#187): EO's sample form, filled from a cancelled
-- receipt, kept append-only with the receipt, and signed by the party CFO.

-- CreateEnum
CREATE TYPE "CancellationReason" AS ENUM ('INELIGIBLE_SOURCE', 'OVER_CONTRIBUTION', 'CORRECTION', 'LOST_ORIGINAL', 'OTHER');

-- AlterEnum
ALTER TYPE "ChangeLogSubjectType" ADD VALUE 'CancellationNotice';

-- AlterTable
ALTER TABLE "receipt_settings" ADD COLUMN     "partyCfoName" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "partyCfoPhone" TEXT NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE "cancellation_notice" (
    "id" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "reasonCategory" "CancellationReason" NOT NULL,
    "explanation" TEXT NOT NULL,
    "refundChequeEnclosed" BOOLEAN NOT NULL,
    "replacementReceiptEnclosed" BOOLEAN NOT NULL,
    "replacementReceiptNumber" TEXT,
    "signedByName" TEXT NOT NULL,
    "signedByPhone" TEXT NOT NULL,
    "signedOn" TIMESTAMP(3) NOT NULL,
    "artifactId" TEXT NOT NULL,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cancellation_notice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "cancellation_notice_receiptId_idx" ON "cancellation_notice"("receiptId");

-- AddForeignKey
ALTER TABLE "cancellation_notice" ADD CONSTRAINT "cancellation_notice_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "receipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cancellation_notice" ADD CONSTRAINT "cancellation_notice_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "artifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "cancellation_notice"
  ADD CONSTRAINT "cancellation_notice_explanation_not_blank" CHECK (btrim("explanation") <> ''),
  ADD CONSTRAINT "cancellation_notice_signed_by_not_blank" CHECK (btrim("signedByName") <> '' AND btrim("signedByPhone") <> ''),
  ADD CONSTRAINT "cancellation_notice_replacement_number" CHECK ("replacementReceiptEnclosed" OR "replacementReceiptNumber" IS NULL);

-- Guarded like every financial table (invariant 5), never hard-deleted, and
-- never updated: a corrected notice is a new row.
CREATE TRIGGER require_change_log_context_cancellation_notice
  BEFORE INSERT OR UPDATE OR DELETE ON cancellation_notice
  FOR EACH ROW EXECUTE FUNCTION require_change_log_context();

CREATE CONSTRAINT TRIGGER assert_change_log_written_cancellation_notice
  AFTER INSERT OR UPDATE ON cancellation_notice
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_change_log_written();

CREATE TRIGGER no_hard_delete_cancellation_notice
  BEFORE DELETE ON cancellation_notice
  FOR EACH ROW EXECUTE FUNCTION trg_no_hard_delete();

CREATE OR REPLACE FUNCTION trg_cancellation_notice_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'cancellation notice % is immutable; record a new notice instead', OLD."id"
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cancellation_notice_immutable
  BEFORE UPDATE ON cancellation_notice
  FOR EACH ROW EXECUTE FUNCTION trg_cancellation_notice_immutable();
