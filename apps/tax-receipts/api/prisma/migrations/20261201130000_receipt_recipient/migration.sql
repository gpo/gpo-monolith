-- A receipt's recipient comes from its contribution and is kept
-- (gpo/gpo-monolith#185, EO item 2, evaluation rows 42 and 49).
--
-- Until now the issuer typed the "Received By" wording on every screen that
-- issues, reissues, reprints, or corrects a receipt, and the receipt did not
-- keep it. Now:
--
-- 1. association_name and campaign_name hold the legal names GPO files with
--    EO for its constituency associations (per riding) and its candidates'
--    campaigns (per riding and election period). The party CFO manages them
--    under the new `recipientNames.manage` permission. Both are guarded,
--    change-logged tables, never hard-deleted.
-- 2. receipt.recipientName records the name each receipt printed. It is
--    required on every new receipt and immutable once set (invariant 7).
--    Receipts issued before this migration keep NULL: the name typed for
--    them was never stored, and it is not guessed at here.

-- AlterEnum
ALTER TYPE "ChangeLogSubjectType" ADD VALUE 'AssociationName';
ALTER TYPE "ChangeLogSubjectType" ADD VALUE 'CampaignName';

-- AlterTable
ALTER TABLE "receipt" ADD COLUMN     "recipientName" TEXT;

-- CreateTable
CREATE TABLE "association_name" (
    "ridingNumber" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "association_name_pkey" PRIMARY KEY ("ridingNumber")
);

-- CreateTable
CREATE TABLE "campaign_name" (
    "periodId" INTEGER NOT NULL,
    "ridingNumber" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_name_pkey" PRIMARY KEY ("periodId","ridingNumber")
);

-- AddForeignKey
ALTER TABLE "campaign_name" ADD CONSTRAINT "campaign_name_periodId_fkey" FOREIGN KEY ("periodId") REFERENCES "period"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A legal name is never blank, and a riding number is Ontario's 1 to 124
ALTER TABLE "association_name"
  ADD CONSTRAINT "association_name_name_not_blank" CHECK (btrim("name") <> ''),
  ADD CONSTRAINT "association_name_riding_range" CHECK ("ridingNumber" BETWEEN 1 AND 124);
ALTER TABLE "campaign_name"
  ADD CONSTRAINT "campaign_name_name_not_blank" CHECK (btrim("name") <> ''),
  ADD CONSTRAINT "campaign_name_riding_range" CHECK ("ridingNumber" BETWEEN 1 AND 124);

-- ===========================================================================
-- Invariant 5 and 4: both registries are guarded and never hard-deleted
-- ===========================================================================

CREATE TRIGGER require_change_log_context_association_name
  BEFORE INSERT OR UPDATE OR DELETE ON association_name
  FOR EACH ROW EXECUTE FUNCTION require_change_log_context();

CREATE CONSTRAINT TRIGGER assert_change_log_written_association_name
  AFTER INSERT OR UPDATE ON association_name
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_change_log_written();

CREATE TRIGGER no_hard_delete_association_name
  BEFORE DELETE ON association_name
  FOR EACH ROW EXECUTE FUNCTION trg_no_hard_delete();

CREATE TRIGGER require_change_log_context_campaign_name
  BEFORE INSERT OR UPDATE OR DELETE ON campaign_name
  FOR EACH ROW EXECUTE FUNCTION require_change_log_context();

CREATE CONSTRAINT TRIGGER assert_change_log_written_campaign_name
  AFTER INSERT OR UPDATE ON campaign_name
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_change_log_written();

CREATE TRIGGER no_hard_delete_campaign_name
  BEFORE DELETE ON campaign_name
  FOR EACH ROW EXECUTE FUNCTION trg_no_hard_delete();

-- ===========================================================================
-- Invariant 7: every new receipt records its recipient, and it never changes
-- ===========================================================================

CREATE OR REPLACE FUNCTION trg_receipt_recipient_required() RETURNS trigger AS $$
BEGIN
  IF NEW."recipientName" IS NULL OR btrim(NEW."recipientName") = '' THEN
    RAISE EXCEPTION 'receipt % must record its recipient (recipientName)', NEW."receiptNumber"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER receipt_recipient_required
  BEFORE INSERT ON receipt
  FOR EACH ROW EXECUTE FUNCTION trg_receipt_recipient_required();

CREATE OR REPLACE FUNCTION trg_receipt_immutable_fields() RETURNS trigger AS $$
BEGIN
  IF NEW."numberSource" IS DISTINCT FROM OLD."numberSource"
    OR NEW."ridingNumber" IS DISTINCT FROM OLD."ridingNumber"
    OR NEW."entityKind" IS DISTINCT FROM OLD."entityKind"
    OR NEW."periodId" IS DISTINCT FROM OLD."periodId"
    OR NEW."issueDate" IS DISTINCT FROM OLD."issueDate"
    OR NEW."contactId" IS DISTINCT FROM OLD."contactId"
    OR NEW."contactNameSnapshot" IS DISTINCT FROM OLD."contactNameSnapshot"
    OR NEW."recipientName" IS DISTINCT FROM OLD."recipientName"
    OR NEW."addressSnapshotId" IS DISTINCT FROM OLD."addressSnapshotId"
    OR NEW."reissuedFromId" IS DISTINCT FROM OLD."reissuedFromId"
  THEN
    RAISE EXCEPTION 'invariant 7: receipt % core fields are immutable once issued', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF OLD."status" NOT IN ('ISSUED', 'LOST') THEN
      RAISE EXCEPTION 'invariant 7: receipt % status % is terminal', OLD."id", OLD."status"
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD."status" = 'LOST' AND NEW."status" = 'ISSUED' THEN
      RAISE EXCEPTION 'invariant 7: receipt % cannot go from LOST back to ISSUED', OLD."id"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF OLD."replacedById" IS NOT NULL AND NEW."replacedById" IS DISTINCT FROM OLD."replacedById" THEN
    RAISE EXCEPTION 'invariant 7: receipt % replacedById is already set', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD."pdfArtifactId" IS NOT NULL AND NEW."pdfArtifactId" IS DISTINCT FROM OLD."pdfArtifactId" THEN
    RAISE EXCEPTION 'invariant 7: receipt % pdfArtifactId is already set', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ===========================================================================
-- Permission: manage recipient names, for the party CFO
-- ===========================================================================
INSERT INTO "role_permission" ("roleKey", "permission")
SELECT "key", 'recipientNames.manage' FROM "role" WHERE "key" = 'party_cfo'
ON CONFLICT DO NOTHING;
