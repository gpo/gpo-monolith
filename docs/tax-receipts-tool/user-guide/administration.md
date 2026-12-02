---
last-reviewed: 2026-10-06
review-interval-days: 90
---

# Administration

[Back to the guide](README.md)

The **Admin** area holds the tool's configuration. You see only the
sections your role has a use for, listed below; if it has none, the
**Admin** link is not shown at all. Almost every change asks for a reason
and is recorded in the [change log](change-log.md).

| Section | Shown to anyone with |
|---|---|
| Periods, Contribution limits, RTD holidays, Ridings, Leadership contestants, Receipts, Emails | *Manage annual settings* |
| Users, Roles | *Manage users and roles* |
| Recipient names | *Manage recipient names* (the party CFO) |
| Kill switch | *Operate the issuance kill switch* |
| Qomon, Sweep | System administrator only |
| Validation rules (reading only) | *Manage annual settings*, *Edit contribution details*, or *Correct contributions* |
| Change log (reading only) | *Read all records*, *Manage annual settings*, or *Manage users and roles* |

## Annual settings

Set these up before each year's contributions arrive. The values are data,
not code, so a change in EO's rules is an admin change, not a software
release.

### Periods

Each EO contribution period: its EO period id, kind (annual, general
election, or by-election), start and end, and for a by-election, its
riding. Contributions are assigned to a period by acceptance date, and an
election period takes priority over the annual one.

Editing a period re-runs validation on every contribution, since moving a
period boundary can put contributions outside their window (rule A1).

### Contribution limits

The limit for each bucket (party, CA, campaign, leadership,
candidate-self) per year. Add, change, or remove buckets as EO's rules
change. Rule B2 checks donors against these.

### RTD holidays

The business-day calendar for each year: the holidays the
[RTD](rtd-filings.md) 15-business-day clock skips. It is seeded with the
standard Ontario statutory holidays; review it each year.

### Ridings

The 124 ridings from EO's riding directory: number, name, and whether the
riding is active, plus the Qomon API key of a riding that runs its own
Qomon space. Import an updated directory as a JSON file; re-importing
updates existing ridings rather than duplicating them. A contribution to a
CA in an inactive riding is flagged (rule A3).

### Leadership contestants

The registry of leadership contestants: name and contest. A leadership
contribution must name an active contestant, and the contestant's name
prints as "Received By" on its receipt. Contestants are never deleted.

## Recipient names

The legal names receipts print as their recipient, in the format GPO files
with EO. Party receipts print "Green Party of Ontario" and leadership
receipts print the contestant's name, so this section holds the other two:

- **Constituency associations:** one name per riding, for example
  `084 Parry Sound Muskoka`. Every riding is listed; a riding marked
  "not recorded" cannot have association receipts issued.
- **Campaigns:** one name per riding per election period, for example
  `047 - Campaign to Elect Aislinn Clancy - 2025`. Choose **New campaign
  name**, pick the election and the riding number, and enter the name. An
  annual period cannot have campaign names.

Each change takes a reason and is recorded in the change log. A receipt
already issued keeps the name it printed. See
[Who a receipt names](issuing-receipts.md#who-a-receipt-names).

## Users and roles

Adding users, assigning roles, CFO designates, deactivation, password
resets, and defining roles are covered in
[Accounts, roles, and access](accounts-and-access.md#managing-users-administrators).

## Kill switch

The law requires the party to be able to stop issuing receipts at once (EFA
s. 25.1(7)), for example at EO's request. **Admin > Kill switch** shows
whether issuance is enabled, and engaging or releasing it needs a reason.

While engaged:

- no receipt can be issued, reissued, or recorded, by any route;
- receipt emails and print batches are held;
- cancelling receipts and other corrections that do not issue a new
  receipt still work, so mistakes can be fixed;
- donor pre-check emails and Notices of Cancellation still go out.

## Qomon

**Admin > Qomon** connects the tool to the party's Qomon space. It is off
until a system administrator turns it on:

- **Off** (the default on a new installation): contributors are saved in
  this tool and their Qomon copies wait, and the party mirror sweep does not
  run.
- **Enabled**: a contributor added or edited in the tool is saved here
  first, then copied to Qomon. Nothing changed in Qomon changes a
  contributor here (see
  [Qomon's copy of a contributor](contributors.md#qomons-copy-of-a-contributor)).

Under **Contributor copies**, the page shows how many contributors are
waiting to be copied to Qomon and how many copies last failed. Waiting
copies are retried after each party sweep; **Send waiting copies now** sends
them straight away and lists any that still fail.

Enabling needs an API key. The key is never shown again once saved; the page
says only whether one is on file, and entering a new one replaces it. The
API base URL is also the default for ridings with their own space. Every
change needs a reason and is recorded in the change log (subject
`QomonSettings`), without the key.

## Receipt layout

**Admin > Receipts** chooses how receipt PDFs are drawn:

- **Legacy**: the long-standing receipt layout.
- **Contributor type**: adds "Contributor Type: Individual" on all three
  copies, as EO's evaluation asks.

The setting applies to every receipt rendered from then on (issues,
reissues, reprints, and corrections). Receipts already stored are never
re-rendered. Changing it needs a reason.

### Notice of Cancellation signatory

**Admin > Receipts** also records the party CFO who signs every
[Notice of Cancellation](corrections.md#notice-of-cancellation): their
name and phone, which print on the notice beside the authorized
signature. A notice cannot be generated until both are recorded. Each
notice keeps the name and phone it was signed with, so a change applies to
notices generated from then on. Changing them needs a reason.

## Emails

**Admin > Emails** holds the **Send real email** switch and the email log.
See [Real email versus simulated email](delivering-receipts.md#real-email-versus-simulated-email).
The switch can only be turned on where the environment allows real
sending. In the log, a simulated email can be played a "delivered" or
"bounced" event to rehearse what happens next.

## Validation rules

A read-only reference of every [validation rule](work-queue.md#the-validation-rules),
grouped by category, showing whether each is implemented yet.

## Change log

See [Change log](change-log.md).

## Dev tools

Shown only in development builds. Includes a button to run the Qomon import
sweep by hand.


## Sweep

**Admin > Sweep** lets a system administrator queue a party incremental sweep.
Select **Queue party incremental sweep** to import changes since the last
successful sweep in the party space. The first run imports the available
transactions when no previous cursor exists.
Qomon must be enabled with a key under Admin > Qomon first.

The page shows the selected run's target, mode, and status: Queued, Running,
Succeeded, Succeeded with warnings, or Failed. A completed run shows its
import summary and any contact warnings. A separate worker must be running
for queued work to start.

You can leave the page while work runs. Its URL includes the selected run,
so reopening that URL or refreshing the browser reloads its status. Active
status updates every 60 seconds and stops updating after completion.
There is no separate Refresh button.

The button explicitly queues an incremental party sweep. API requests default
to incremental when no mode is supplied; full sweeps remain available through
the API. Riding sweeps still use the existing
synchronous controls. Scheduling, retries,
cancellation, and a browsable run history are coming in later slices.
Avoid starting a synchronous sweep while queued work is running.
