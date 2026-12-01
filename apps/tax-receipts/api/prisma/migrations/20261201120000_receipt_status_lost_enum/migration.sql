-- A lost receipt's status reads LOST (gpo/gpo-monolith#188, EO item 4.1,
-- evaluation row 59). The value is added in its own migration: Postgres
-- cannot use a new enum value in the transaction that adds it, and the next
-- migration moves existing lost receipts to it.

-- AlterEnum
ALTER TYPE "ReceiptStatus" ADD VALUE 'LOST' AFTER 'ISSUED';
