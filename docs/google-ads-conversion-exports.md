# Conversion feeds on the existing sheet publisher

The ten-minute CRM sync optionally mirrors Twenty's native stage audit, then the
existing publisher produces the ordinary leads tab plus dedicated `Upload` and
`Retractions` tabs in the same workbook. There is no new scheduler, Apps Script,
Ads API integration or Google private key. Marketing configures the Google Ads
imports separately; publishing a sheet does not confirm that Ads accepted it.

## Private configuration and state

The existing subscription in `public.crm_sheet_exports` holds an `options` JSON
object. Its private JSON copy remains in the worker's configuration directory
outside Git. Destination IDs, the conversion action name, filters and the backfill
start are supplied there. The disabled example is
`scripts/fixtures/google-ads-conversions.example.json`.

```json
{
  "sort": { "field": "createdAt", "direction": "DESCENDING" },
  "conversions": {
    "uploadSheetId": 1,
    "retractionsSheetId": 2,
    "name": "YOUR_CONVERSION_ACTION",
    "from": "2026-10-11T18:30:00.000Z",
    "qualifiedStages": [
      "RFQ_RECEIVED", "PROPOSAL_DRAFTED", "PROPOSAL_SHARED", "FOLLOW_UP",
      "SITE_VISIT", "NEGOTIATION", "AGREEMENT_WORK", "MONEY_COLLECTION", "DEAL_CLOSED"
    ],
    "retractionStage": "RFQ_NOT_RELEVANT"
  }
}
```

The IDs above are placeholders for separate, pre-created tabs. No subscription
may own another subscription's primary or conversion tabs. Each conversion tab
must be empty or have exactly the expected headers and no extra data columns.
The conversion action, qualification policy and start cannot silently change
after initialization. Create a separate subscription for a different action.

`crm_stage_events` stores only native stage transitions: event ID, opportunity ID,
before/after stages and source timestamps. `crm_sheet_conversion_state` stores
durable lead validity and conversion episodes, keyed by subscription. Both tables
have RLS and revoke public/API-role access, like the existing configuration table.
They contain customer data and must remain private. Do not delete the episode
ledger to retry a failed delivery; it prevents duplicate conversion timestamps.

## Qualification and deduplication

New leads must match the subscription filters. A native GCLID is copied exactly,
without trimming or parsing description text. Missing GCLIDs cannot qualify.
The first entry into a configured qualified stage opens a conversion. Subsequent
stage changes, including lost/on-hold, retain it unless the retraction stage is
entered. Leads never seen in a qualified stage are excluded.

Deduplication is by exact GCLID. The earliest qualification among duplicate
submissions opens one episode. That conversion stays active while any previously
qualified submission remains valid. When the last becomes not relevant, the
publisher removes the Upload row and records one retraction. A later qualification
opens a new episode and conversion time. Simultaneous changes across duplicates
are evaluated together, avoiding a false temporary retraction.

Published conversion times are frozen, including when a duplicate with earlier
history arrives later. Deletion or leaving a filter does not retract an already
counted conversion; retained lead IDs continue to be checked for stage changes.
Changing a retained lead's GCLID fails closed for operator review. A late historical
qualification that would reopen an already retracted episode also requires review.

Native audit `happensAt` is the preferred time. The audit is synchronized inside the
existing CRM lock, with complete-pagination checks and a ten-minute overlap. If
native history is absent, the legacy poll's **detected_at**, or the first observed
qualified snapshot, supplies the fallback. The publisher never uses lead createdAt,
updatedAt, or the legacy transition's record-update clock as a qualification time.
That fallback is persisted and stays frozen. Source/audit freshness failures leave
the conversion tabs untouched. If a newly added subscription needs history earlier
than the initial audit import, backfill that audit range before enabling it.

## Feed contracts

`Upload` has exactly:

```text
Google Click ID | Conversion Name | Conversion Time
```

`Retractions` has exactly:

```text
Google Click ID | Conversion Name | Conversion Time | Adjustment Time | Adjustment Type
```

All cells are literal text. Both timestamps use `yyyy-MM-dd HH:mm:ss+05:30`.
Adjustment Type is `RETRACT`. **Conversion Time identifies the original episode**;
Adjustment Time is when the last valid submission became not relevant. Google
requires GCLID plus the original conversion time when no order ID was uploaded:
[Google adjustment requirements](https://support.google.com/google-ads/answer/7686280?hl=en).

After requalification, the same GCLID can legitimately appear in both tabs with
different conversion times. Multiple retracted episodes for one GCLID are also
valid. The original handoff validator's GCLID-only uniqueness and disjointness
rules do not allow this requested behavior; use the episode-aware validator below.
Retractions are retained as an append-only event history; retries do not append
duplicate adjustments. Google import schedules and acceptance remain a separate
Marketing setup. Removing a row alone does not retract an Ads conversion.

## Backfill and prior uploads

Initialize once from all available native/observed stage history. Historical
episodes that closed before initial publication are not emitted as new conversions
or invented retractions. If conversions were already manually uploaded, preserve
their exact timestamps using a private baseline file before enabling the subscription:

```json
{
  "through": "2026-12-01T18:30:00.000Z",
  "conversions": [
    { "gclid": "SYNTHETIC_CLICK", "conversionAt": "2026-11-01T06:00:00.000Z" }
  ]
}
```

```bash
npm run sheets:migrate
npm run sheets:configure -- /private/subscription.json
npm run sheets:conversions-seed -- subscription-id /private/baseline.json
npm run sheets:conversions-preview -- subscription-id --output /tmp/conversion-preview.json
```

Seeding requires a disabled, configured subscription and an absent ledger. It
cannot overwrite live history. Preview requires fresh completed CRM/audit snapshots;
it writes no DB or Sheets data. Output files are created exclusively with mode 0600.
Retain the supplied manual-upload times even if older stage evidence disagrees:
changing one could cause Google to count the same lead again. Record discrepancies
in a private validation report, never check baseline/customer CSVs into Git.

After reviewing the preview, enable the private configuration and register it again.
The next ten-minute tick publishes it. Only that subscription needs pausing for
setup; other sheet exports continue. The ledger commits under the publisher's
fenced lease before Sheets writes. Lost acknowledgements or partial batches converge
on the next tick without moving times. A prepared conversion may not yet have been
consumed by Google, so an adjustment can be unmatched there; review Ads import results.

## Dates and verification

Use `{ "field": "createdAt", "format": "sheet-datetime", "timeZone": "Asia/Kolkata" }`
and the corresponding updatedAt column for actual Sheet date/time numbers. Their
wall-clock time is explicitly converted to the configured zone. Sorting moves the
entire lead row, including any manual columns, newest first. Conversion feed times
remain text with offsets, as required for import.

Download the two tabs as CSV and run:

```bash
python3 scripts/validate-conversion-feeds.py /private/Upload.csv /private/Retractions.csv \
  --name 'YOUR_CONVERSION_ACTION' --baseline /private/prior-upload.csv
```

The validator checks headers, timestamp syntax/order, action name, active GCLID
uniqueness, adjustment episode uniqueness and the supplied baseline within 120
seconds. It prints only counts and row numbers. Do not treat passing CSV validation
as proof of Google Ads ingestion.

Regression coverage includes duplicate validity, within-tick requalification,
simultaneous submissions, observation fallback, manual baseline preservation,
lost-response convergence, stale sources, lease fencing, private tables, destination
conflicts, literal formula-like values, native dates and preservation of manual notes.
