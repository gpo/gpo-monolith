-- Receipts issued from CiviCRM before the cutover (#191). The history import
-- records them with their CiviCRM numbers, so they are exempt from the
-- SEQUENCE checks of invariant 3, like FOREIGN numbers. The import raises
-- the GPO- sequence counter past the highest CiviCRM number, so no number
-- is ever reused.
ALTER TYPE "ReceiptNumberSource" ADD VALUE 'LEGACY';
