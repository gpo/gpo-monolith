-- Virtual terminal: card payments through Stripe (#183).
--
-- 1. A card payment and its contribution are saved PENDING before Stripe is
--    called, and become RECEIVED / ACTIVE only when Stripe confirms. One that
--    never completes is VOIDED, never deleted.
-- 2. card_payment holds the Stripe side of each payment; stripe_record keeps
--    every Stripe API response and webhook exactly as received, append-only.
-- 3. New permissions `payment.charge` and `stripeRecords.read`, and a new
--    built-in role for riding volunteers.

-- CreateEnum
CREATE TYPE "CardPaymentStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'DECLINED', 'FAILED', 'ABANDONED');

-- CreateEnum
CREATE TYPE "CardPaymentFrequency" AS ENUM ('ONE_TIME', 'MONTHLY');

-- AlterEnum
ALTER TYPE "ChangeLogSubjectType" ADD VALUE 'CardPayment';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ContributionStatus" ADD VALUE 'PENDING';
ALTER TYPE "ContributionStatus" ADD VALUE 'VOIDED';

-- AlterEnum
ALTER TYPE "EmailPurpose" ADD VALUE 'PAYMENT_CONFIRMATION';

-- AlterEnum
ALTER TYPE "PaymentSource" ADD VALUE 'VIRTUAL_TERMINAL';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "PaymentState" ADD VALUE 'PENDING';
ALTER TYPE "PaymentState" ADD VALUE 'VOIDED';

-- AlterEnum
ALTER TYPE "WorkItemKind" ADD VALUE 'PAYMENT';

-- CreateTable
CREATE TABLE "card_payment" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "CardPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "frequency" "CardPaymentFrequency" NOT NULL DEFAULT 'ONE_TIME',
    "processorMode" TEXT NOT NULL,
    "stripePaymentIntentId" TEXT,
    "stripeChargeId" TEXT,
    "stripePayoutId" TEXT,
    "cardholderName" TEXT,
    "cardholderMismatch" BOOLEAN NOT NULL DEFAULT false,
    "failureCode" TEXT,
    "declineCode" TEXT,
    "failureMessage" TEXT,
    "takenByUserId" TEXT NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "card_payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stripe_record" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "stripeEventId" TEXT,
    "stripeObjectId" TEXT,
    "cardPaymentId" TEXT,
    "httpStatus" INTEGER,
    "body" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stripe_record_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "card_payment_paymentId_key" ON "card_payment"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "card_payment_idempotencyKey_key" ON "card_payment"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "card_payment_stripePaymentIntentId_key" ON "card_payment"("stripePaymentIntentId");

-- CreateIndex
CREATE INDEX "card_payment_status_createdAt_idx" ON "card_payment"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "stripe_record_stripeEventId_key" ON "stripe_record"("stripeEventId");

-- CreateIndex
CREATE INDEX "stripe_record_stripeObjectId_idx" ON "stripe_record"("stripeObjectId");

-- CreateIndex
CREATE INDEX "stripe_record_cardPaymentId_idx" ON "stripe_record"("cardPaymentId");

-- AddForeignKey
ALTER TABLE "card_payment" ADD CONSTRAINT "card_payment_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "card_payment" ADD CONSTRAINT "card_payment_takenByUserId_fkey" FOREIGN KEY ("takenByUserId") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ===========================================================================
-- 1. Lifecycle: a PENDING contribution can still change (to ACTIVE or VOIDED)
-- ===========================================================================
-- Replaces the contribution_corrections version: PENDING joins ACTIVE as a
-- row that may be updated. SUPERSEDED, REFUNDED, and VOIDED stay frozen.

CREATE OR REPLACE FUNCTION trg_contribution_immutable() RETURNS trigger AS $$
BEGIN
  IF OLD."status"::text NOT IN ('ACTIVE', 'PENDING') THEN
    RAISE EXCEPTION 'contribution % is % and is history; correct the row that replaced it', OLD."id", OLD."status"
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD."status"::text = 'PENDING' AND NEW."status"::text NOT IN ('PENDING', 'ACTIVE', 'VOIDED') THEN
    RAISE EXCEPTION 'pending contribution % can only become ACTIVE or VOIDED', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."supersedesId" IS DISTINCT FROM OLD."supersedesId" THEN
    RAISE EXCEPTION 'contribution % supersedesId is fixed at creation', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF (
    NEW."paymentId" IS DISTINCT FROM OLD."paymentId"
    OR NEW."contactId" IS DISTINCT FROM OLD."contactId"
    OR NEW."amountCents" IS DISTINCT FROM OLD."amountCents"
    OR NEW."acceptedAt" IS DISTINCT FROM OLD."acceptedAt"
    OR NEW."periodId" IS DISTINCT FROM OLD."periodId"
    OR NEW."ridingNumber" IS DISTINCT FROM OLD."ridingNumber"
    OR NEW."entityKind" IS DISTINCT FROM OLD."entityKind"
    OR NEW."goodsServices" IS DISTINCT FROM OLD."goodsServices"
    OR NEW."nonDeductibleCents" IS DISTINCT FROM OLD."nonDeductibleCents"
  ) AND (
    EXISTS (SELECT 1 FROM receipt_allocation WHERE "contributionId" = OLD."id")
    OR EXISTS (SELECT 1 FROM rtd_inclusion WHERE "contributionId" = OLD."id")
  ) THEN
    RAISE EXCEPTION 'contribution % backs a receipt or an RTD filing; its material fields change only by superseding it', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Invariant 1 (payment half): a pending contribution holds its share of the
-- payment too, so ACTIVE and PENDING together stay within the amount.
CREATE OR REPLACE FUNCTION check_payment_sum(p_payment_id text) RETURNS void AS $$
DECLARE
  v_amount integer;
  v_active integer;
BEGIN
  SELECT p."amountCents" INTO v_amount FROM payment p WHERE p."id" = p_payment_id;
  IF v_amount IS NULL THEN
    RETURN;
  END IF;

  SELECT COALESCE(SUM(c."amountCents"), 0)
    INTO v_active
  FROM contribution c
  WHERE c."paymentId" = p_payment_id
    AND c."status"::text IN ('ACTIVE', 'PENDING');

  IF v_active > v_amount THEN
    RAISE EXCEPTION
      'invariant 1: payment % has active contributions of %c which exceed its amount of %c',
      p_payment_id, v_active, v_amount
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$ LANGUAGE plpgsql;

-- ===========================================================================
-- 2. Never deleted; raw Stripe records never edited either
-- ===========================================================================

CREATE TRIGGER no_hard_delete_card_payment
  BEFORE DELETE ON card_payment
  FOR EACH ROW EXECUTE FUNCTION trg_no_hard_delete();

CREATE OR REPLACE FUNCTION trg_stripe_record_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'stripe_record rows are kept exactly as received: never updated or deleted'
    USING ERRCODE = 'raise_exception';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER stripe_record_append_only
  BEFORE UPDATE OR DELETE ON stripe_record
  FOR EACH ROW EXECUTE FUNCTION trg_stripe_record_append_only();

-- ===========================================================================
-- 3. Permissions and the riding volunteer role
-- ===========================================================================
-- `payment.charge` (take a card payment) goes to the head office roles that
-- already enter payments, where the built-in role still exists.
INSERT INTO "role_permission" ("roleKey", "permission")
SELECT "key", 'payment.charge' FROM "role"
WHERE "key" IN ('party_cfo', 'administrator')
ON CONFLICT DO NOTHING;

INSERT INTO "role" ("key", "name", "description", "builtIn", "updatedAt")
VALUES (
  'riding_volunteer',
  'Riding volunteer',
  'Takes card payments for donors, limited to their granted riding(s).',
  true,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "role_permission" ("roleKey", "permission")
VALUES ('riding_volunteer', 'payment.charge')
ON CONFLICT DO NOTHING;
