---
last-reviewed: 2026-10-06
review-interval-days: 30
---

# Current limitations

[Back to the guide](README.md)

What the tool does not do yet, as of 2026-10. Each entry says what to do in
the meantime. This page changes fastest; check it before relying on the
gap still being there.

## Getting data in

| Gap | Meanwhile |
|---|---|
| The Qomon import sweep does not run on a schedule. | A system administrator queues a party incremental sweep under [Admin > Sweep](administration.md#sweep). Full party sweeps can be queued through the API; riding sweeps still use the synchronous API or development controls. |
| Contribution riding, entity kind, and received-by often cannot be worked out from Qomon data, so imports arrive with "Intake" items. | Confirm each in the [work queue](work-queue.md); bulk edit helps with batches. |
| A later edit to an imported transaction in Qomon is not applied; it opens a sync incident. | Decide case by case, and correct the contribution if needed. |
| Historical (CiviCRM) data is loaded at cutover, from the command line, not from a screen. | See [CiviCRM history import](../civicrm-import.md). Cancelling or reprinting a CiviCRM receipt from Cedar is not settled yet; ask the CFO first. |

## Card payments

| Gap | Meanwhile |
|---|---|
| Monthly card payments are not available. | Take a one-time payment, or ask the donor to set up a monthly gift online. |
| A card payment cannot be refunded from the tool. | Refund in Stripe, then run the matching [correction](corrections.md). |

## Access

| Gap | Meanwhile |
|---|---|
| Manually creating, or assigning, work items has no screen. | |

## Validation

| Gap | Meanwhile |
|---|---|
| Rules A9 (goods-and-services invoice) and B5 (payer name on a cheque) are not implemented. | Check these by hand. |
| Rule B4 (duplicate donor) matches on email only. The contributor form separately warns about the same name and postal code. | |

## Receipting and delivery

| Gap | Meanwhile |
|---|---|
| Receipts issued outside the tool (EO stock, handwritten) can be recorded through the API only. | |
| The cover letter and email wording are typed in each time; there is no stored template. | Keep the agreed wording somewhere to paste from. |
| Print batches are in receipt-number order, not postal-code order. | |
| Deliveries are not logged on the donor's Qomon record (Qomon has no place for them). | The tool's change log and email log are the record. |

## Corrections

| Gap | Meanwhile |
|---|---|
| Notices of Cancellation are not generated or sent automatically after a correction, and print batches do not include them. | Generate each one from the cancelled receipt, then email it (**Email to donor**) or open it and mail it by hand. |
| Splitting a receipt, and undoing a merge, are API-only. | |
| A DC-1A amendment has no button to produce it. | Generate it through the API (`POST /rtd/contributions/:id/dc1a`), then send it to EO and resolve the Owed to EO item. |
| A moved contribution gets its own new receipt rather than joining the new donor's existing one. | |

## Reporting and the space ladder

| Gap | Meanwhile |
|---|---|
| There is no reconciliation screen (matching contributions to deposits and transfers). | Reconcile outside the tool. |
| Only the *issued* and *delivered* stages move on their own; *queue-clear*, *reconciled*, *reported*, and *sent-to-cfo* do not. | Use the dashboard's open-flag count and the entity reports screen's statuses instead. |
| The dashboard has no RTD deadline column. | Deadlines are on the [RTD filings](rtd-filings.md) screen. |
| Combined (all-entities) ALL and S2P2 files cannot be generated from the screen. | |
| RTD filings are emailed to EO by hand. | Download, email, then confirm sent. |
| The AR-1 annual return package is not built. | |
