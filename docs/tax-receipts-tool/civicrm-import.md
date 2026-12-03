---
last-reviewed: 2026-12-02
review-interval-days: 90
---

# CiviCRM history import

From the cutover date Cedar is GPO's receipting database, but every earlier
contributor, contribution, and receipt is in CiviCRM. The history import
(#191) brings that history into Cedar, so Cedar can show a contributor's
past giving, check contribution limits that span the cutover, flag duplicate
contributors against people already in CiviCRM, and hold every receipt EO
already has on file.

It is run once at cutover by someone with database access, from the command
line, and it can be run again safely.

## What it keeps

- **Contributors keep their CiviCRM contact ids** as Cedar's contributor ids,
  the ids EO already holds. Cedar numbers its own contributors from
  10,000,000, so the two never collide.
- **Receipts keep their CiviCRM numbers**, with their status (issued,
  cancelled, void, or lost), issue date, the name and address they were
  issued to, their recipient ("Received By"), which receipt replaced a
  cancelled one, and how much of each contribution they cover. They are
  marked as CiviCRM receipts (number source `LEGACY`), and Cedar has no PDF
  for them.
- **Contributions** keep their amount, acceptance date, EO period, entity,
  riding, leadership contestant, received-by, and type. Each one arrives on
  its own payment, marked as a legacy import, with the external reference
  `civicrm:contribution:<id>`.
- **Cedar's next receipt number follows the last one CiviCRM issued.** After
  the import the GPO- sequence counter is raised to the highest number on any
  CiviCRM receipt (the digits a number ends with), and never lowered. No
  number is ever reused.
- **Every row is in the audit trail.** Each one is written inside a
  change-logged transaction with the run's reason and the person running it.
  Every database invariant holds: a receipt can never cover more than its
  contribution's eligible amount, and nothing is deleted.

Records are never changed by a second run: a contributor, contribution, or
receipt already in Cedar is left alone, so a run that stopped partway can
simply be run again.

## The extract

A folder of CSV files with a header row, UTF-8, one row per record. Columns
can come in any order; columns not listed are ignored. Dates are
`YYYY-MM-DD`, or `YYYY-MM-DD HH:MM[:SS]`, read as Ontario time. Amounts are
in dollars (`1234.50`; a `$` and thousands separators are fine).

### contributors.csv

| Column | Required | Notes |
|---|---|---|
| `contact_id` | yes | The CiviCRM contact id, a whole number below 10,000,000 |
| `first_name`, `last_name` | yes (columns) | At least one of them, or `organization_name`, must be filled in |
| `organization_name` | no | For an organization that gave before Ontario banned it; flagged for review |
| `contributor_type` | no | `I` (the default) for an individual; anything else is flagged |
| `email` | no | |
| `street_address`, `city`, `province`, `postal_code`, `country` | no | Province defaults to ON, country to CA |

### contributions.csv

| Column | Required | Notes |
|---|---|---|
| `contribution_id` | yes | The CiviCRM contribution id |
| `contact_id` | yes | Must be in contributors.csv |
| `amount` | yes | |
| `received_date` | yes | The acceptance date |
| `period_id` | yes | The EO period id; must be in Cedar or in periods.csv |
| `entity` | yes | `P` party, `A` association, `C` campaign, or `LC` leadership contestant |
| `riding_number` | for `A` and `C` | Blank for `P` and `LC` |
| `leadership_contestant` | for `LC` | The contestant's name, as entered under Admin > Leadership contestants |
| `received_by` | no | `GPO` (the default) or `ENTITY` |
| `contribution_type` | no | `MO` money (the default) or `GS` goods and services |
| `non_deductible_amount` | no | Defaults to 0 |
| `payment_method` | no | `CARD`, `CHEQUE`, `CASH`, `PAD`, `EFT`, `IN_KIND`, or `OTHER` (the default) |
| `status` | no | `RECEIVED` (the default) or `REFUNDED`; leave out contributions never received |
| `source_code`, `note` | no | |

### receipts.csv

| Column | Required | Notes |
|---|---|---|
| `receipt_number` | yes | Exactly as printed |
| `contact_id` | yes | Who the receipt was issued to; must be in contributors.csv |
| `issue_date` | yes | |
| `status` | yes | `I` issued, `C` cancelled, `V` void, or `L` lost |
| `allocations` | yes | The contributions it covers, as `contribution_id:amount`, separated by semicolons. Leave out `:amount` for the contribution's whole eligible amount |
| `recipient` | no | "Received By" as printed. Left blank, Cedar uses the name under Admin > Recipient names, which is today's name; fill it in where the entity's name has changed since |
| `name_on_receipt` | no | Defaults to the contributor's name |
| `street_address`, `city`, `province`, `postal_code`, `country` | no | The address as printed; defaults to the contributor's |
| `replaced_by` | no | For a cancelled or void receipt, the number of the receipt that replaced it |

A receipt's contributions must all be to the same period, entity, riding,
and contestant, since the receipt is filed under one of each.

### periods.csv (optional)

EO periods Cedar does not have yet. A period already in Cedar is left as it
is.

| Column | Required | Notes |
|---|---|---|
| `period_id` | yes | The EO period id |
| `name` | yes | For example "2019 Annual" |
| `kind` | yes | `ANNUAL`, `GENERAL_ELECTION`, or `BY_ELECTION` |
| `starts_on`, `ends_on` | yes | The first and last day |
| `riding_numbers` | for by-elections | Separated by semicolons |

## Running it

From `apps/tax-receipts/api`, with the target database's `DATABASE_URL` in
`.env`:

```bash
# dry run: checks the extract against Cedar and writes the report, changes nothing
pnpm import:civicrm -- --extract ./civicrm-extract --out ./civicrm-report \
  --filed-all ./filed/2024_ALL.csv --filed-all ./filed/2025_ALL.csv

# the import itself
pnpm import:civicrm -- --extract ./civicrm-extract --out ./civicrm-report \
  --filed-all ./filed/2024_ALL.csv --actor cfo@example.org \
  --reason "CiviCRM history import, extract of 2026-12-15" --apply
```

In a built image, `node dist/legacy/cli.js` takes the same options.
`--actor` names the Cedar user recorded on every change-log entry (left out,
the entries record the system). `--filed-all` can be given once for each ALL
report GPO filed with EO.

Each run writes two files to the report folder:

- `report.md`: what the extract holds, what Cedar already had, and what was
  (or would be) written; every error and flagged anomaly (the first 50 of
  each); counts and totals per period and entity, with whether Cedar now
  holds exactly the same; and, for each filed ALL report, every receipt EO
  holds that Cedar is missing or holds with a different status, amount, or
  period.
- `problems.csv`: every error and flagged anomaly, with its file and line.

**Errors stop the import, and nothing is written** until they are fixed:
values that cannot be read, references to records that are not in the
extract, a period or leadership contestant Cedar does not have, a receipt
number Cedar itself issued, or receipts that together cover more than a
contribution's eligible amount.

**Flagged anomalies are imported as they are**, for the CFO to review: an
organization contributor, a receipt with no complete address, a live receipt
on a refunded contribution, a receipt covering another contact's
contribution, or a contribution with no receipt.

## After the import

- CiviCRM receipts appear wherever Cedar lists receipts and in Cedar's ALL
  and S2P2 reports for their periods. They are never emailed or printed by
  Cedar, and cannot be reprinted from it (there is no PDF).
- Imported contributions count toward contribution limits.
- Open question: whether a CiviCRM receipt is cancelled or reprinted from
  Cedar after the cutover, or the old way (Party CFO Handbook p. 57). Until
  that is settled, cancel or correct one in Cedar only on the CFO's say.
- A contribution CiviCRM never receipted shows in its space on the dashboard
  like any unreceipted contribution. Contributions accepted before the
  approval's effective date are receipted the old way (Party CFO Handbook
  p. 57), so do not issue a Cedar receipt for one.

Code: `apps/tax-receipts/api/src/legacy/` (`civicrm-extract.ts` reads and
checks the files, `civicrm-import.ts` writes them, `civicrm-reconcile.ts`
builds the report, `cli.ts` runs it).
