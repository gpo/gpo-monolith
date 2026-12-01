-- A lost receipt's status reads LOST (gpo/gpo-monolith#188, EO item 4.1,
-- evaluation row 59).
--
-- Until now a lost receipt stayed status ISSUED with a separate `lost` flag.
-- EO reads the status in the receipt record and asked that it say Lost, so
-- the flag becomes a status:
--
-- 1. Every receipt still ISSUED with `lost` set moves to LOST, in a
--    change-logged transaction (receipt is a guarded table, invariant 5).
--    A lost receipt that was later cancelled or voided keeps that status;
--    its lost-copy reprint stays in receipt_reprint.
-- 2. LOST is a live status, like ISSUED: invariant 1 counts its allocations,
--    so a lost receipt still uses up its contributions' eligible amounts.
-- 3. Invariant 7's lifecycle: ISSUED -> LOST, and ISSUED or LOST ->
--    CANCELLED/VOID. Nothing returns to ISSUED from LOST (the rule the
--    one-way `lost` flag enforced), and CANCELLED/VOID stay terminal.
-- 4. The `lost` column is dropped. Its values are in the change log, both
--    from the reprints that set it and from step 1.

-- ===========================================================================
-- 1. Move lost receipts to LOST
-- ===========================================================================

DO $$
DECLARE
  v_reason constant text :=
    'A lost receipt''s status reads LOST (#188): the lost flag becomes the receipt status';
  v_cid constant text := 'migration-20261201120100-receipt-status-lost';
BEGIN
  PERFORM set_config('app.correlation_id', v_cid, true);
  PERFORM set_config('app.actor', 'system', true);

  INSERT INTO change_log_entry ("id", "subjectType", "subjectId", "actorUserId", "reason", "before", "after", "correlationId")
  SELECT gen_random_uuid()::text, 'Receipt'::"ChangeLogSubjectType", r.id, NULL, v_reason,
         jsonb_build_object('status', 'ISSUED', 'lost', true),
         jsonb_build_object('status', 'LOST'),
         v_cid
  FROM receipt r
  WHERE r."status" = 'ISSUED' AND r."lost";

  UPDATE receipt SET "status" = 'LOST' WHERE "status" = 'ISSUED' AND "lost";
END;
$$;

-- Run the deferred invariant 1 and 5 checks now: ALTER TABLE refuses a
-- table with pending trigger events
SET CONSTRAINTS ALL IMMEDIATE;

-- ===========================================================================
-- 2. Invariant 1 counts LOST receipts
-- ===========================================================================

CREATE OR REPLACE FUNCTION check_allocation_sum(p_contribution_id text) RETURNS void AS $$
DECLARE
  v_eligible integer;
  v_issued integer;
BEGIN
  SELECT c."amountCents" - c."nonDeductibleCents"
    INTO v_eligible
  FROM contribution c
  WHERE c."id" = p_contribution_id;

  IF v_eligible IS NULL THEN
    RETURN;
  END IF;

  SELECT COALESCE(SUM(a."amountCents"), 0)
    INTO v_issued
  FROM receipt_allocation a
  JOIN receipt r ON r."id" = a."receiptId"
  WHERE a."contributionId" = p_contribution_id
    AND r."status" IN ('ISSUED', 'LOST');

  IF v_issued > v_eligible THEN
    RAISE EXCEPTION
      'invariant 1: contribution % has issued allocations of %c which exceed its eligible amount of %c',
      p_contribution_id, v_issued, v_eligible
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$ LANGUAGE plpgsql;

-- ===========================================================================
-- 3. Invariant 7: the receipt lifecycle with LOST, without the lost flag
-- ===========================================================================

CREATE OR REPLACE FUNCTION trg_receipt_immutable_fields() RETURNS trigger AS $$
BEGIN
  IF NEW."numberSource" IS DISTINCT FROM OLD."numberSource"
    OR NEW."ridingNumber" IS DISTINCT FROM OLD."ridingNumber"
    OR NEW."entityKind" IS DISTINCT FROM OLD."entityKind"
    OR NEW."periodId" IS DISTINCT FROM OLD."periodId"
    OR NEW."issueDate" IS DISTINCT FROM OLD."issueDate"
    OR NEW."contactId" IS DISTINCT FROM OLD."contactId"
    OR NEW."contactNameSnapshot" IS DISTINCT FROM OLD."contactNameSnapshot"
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
-- 4. Drop the lost flag
-- ===========================================================================

ALTER TABLE "receipt" DROP COLUMN "lost";
