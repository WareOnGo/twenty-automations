# Push exports from the CRM mirror

The existing ten-minute `/sync` job runs the exporter after reminders. It reads
`opportunities` in Postgres and pushes to Google Sheets directly. There is no Apps
Script, additional scheduler, or live Twenty dependency in the export path. Channel
partners and Google Ads use the same format, filter evaluator, and delivery code.

The exporter is the publisher; each private configuration row is a sheet
subscription with its own filters and ordered columns:

```text
Existing ten-minute cron → /sync → synced Postgres mirror → sheet publisher
                                                          ├─ subscription A: filters + columns → tab A
                                                          └─ subscription B: filters + columns → tab B
```

There is no broker or extra cron. Each successful source refresh feeds the same
publisher, including the existing nightly full sync. Configuration changes take
effect on the next run. A failed subscriber is retried independently and does not
prevent the others from publishing.

Delivery is disabled by default. Sheet links, partner values, and credentials are
provided separately; the repository contains no real partner configuration.

See the [AWS/Google setup record](aws-google-sheets-setup.md) for the installed
authentication configuration and verification results.

## Configuration

One private `crm_sheet_exports` row defines one destination tab:

| Field | Meaning |
| --- | --- |
| `id` | Stable lowercase identifier for configuration and run status |
| `enabled` | Per-export switch, initially `false` |
| `spreadsheetId` | Spreadsheet ID from its URL; nullable while preparing |
| `sheetId` | Numeric tab ID (`gid`), including `0`; survives tab renames |
| `filters` | Nonempty list of conditions, combined with AND |
| `columns` | Ordered field keys or display-rule objects; `opportunityId` must be first |
| `options` | Optional date sort and stateful conversion-feed configuration |

A destination tab can belong to only one export. Credentials are never stored in
this table. RLS and revoked public/API-role access keep configuration private.

Scalar fields accept `eq` with a string or `in` with a nonempty string array.
`channelPartnerAssigned` and `repeatClient` accept `containsAny` with a nonempty
string array. Values match exactly, including case. Filters reference stored CRM
values, not display labels. Additional conditions narrow the same export without
writing partner-specific code. Unknown fields/operators and empty filters fail.
The compound contact fields (`pocName`, `pocPhoneNumber`, `companyEmail`) are
display-only; their object values are not scalar filter values.

The production subscription files live outside the checkout in
`/home/ec2-user/.config/crm-automations/sheet-exports/`, with mode `0600` inside a
mode-`0700` directory. The current filenames are `channel-partner-export.json`
and `google-ads-export.json`; their real destinations and selected partner value
are private configuration. The application reads registered database rows, so
editing a file takes effect only after running `sheets:configure`:

```bash
# Run on the worker from /home/ec2-user/app.
npm run sheets:preview -- --config=/home/ec2-user/.config/crm-automations/sheet-exports/channel-partner-export.json
npm run sheets:configure -- /home/ec2-user/.config/crm-automations/sheet-exports/channel-partner-export.json
```

Use the other file for the ads subscription, or add a new file with a unique ID
for a future subscriber. Confirm the filter's exact API value against Twenty
metadata when setting it up; recurring publication reads only the synced mirror.

Use `npm run sheets:fields` to list the supported field keys and default columns.
The shared field allowlist is in `src/lib/sheet-export.js`; exposing another simple
CRM field requires adding its key there, with no new exporter or scheduler.

Two disabled templates are provided:

- `scripts/fixtures/channel-partner-export.example.json`: replace the placeholder
  with the exact value in the mirror's `channelPartnerAssigned` array.
- `scripts/fixtures/google-ads-export.example.json`: selects
  `leadSource = WEBSITE_GOOGLE_ADS`.

Both templates include `description` and external contact name, primary phone,
and primary company email. The partner template adds `channelPartnerAssigned`,
while the ads template adds `leadSource` and `gclid`. They can use completely
different column lists. `gclid` reads the mirror's native `gclidGoogleAds` field,
including when used in a filter; it does not guess IDs from description text.
Missing source values remain blank.

A column may be a field key or an object with display rules:

```json
[
  "opportunityId",
  { "field": "createdAt", "format": "datetime", "timeZone": "Asia/Kolkata" },
  { "field": "description", "excludeLinePrefixes": ["Google click ID:"] },
  "pocName", "pocPhoneNumber", "companyEmail"
]
```

Headers remain the field keys. `datetime` supports date fields and renders an
explicit zone, for example `02 Dec 2026, 02:20 IST`; its default zone is UTC when
omitted. Unformatted date columns retain their source strings. Invalid zones,
options, or nonempty formatted dates fail before publishing.

`sheet-datetime` writes numeric Sheet date/time cells displayed in the specified
zone. With a native date column, `options.sort` can select its `field` and direction
(`ASCENDING` or `DESCENDING`); sorting preserves the entire row and its manual cells.
The ads template uses native dates and createdAt descending. Partner display rules
remain independent. For optional Upload/Retractions tabs backed by durable stage
history, see [conversion feeds](google-ads-conversion-exports.md).

Description exclusions remove whole lines whose leading text matches a literal
prefix, ignoring case and leading whitespace. They are limited to 20 prefixes
of at most 100 characters each. The partner template removes the click-ID line;
the ads template keeps the complete description and adds its separate click-ID
column. Remaining line breaks are preserved. These rules affect only the sheet
projection; the source mirror is unchanged. No partner name determines behavior.
Display rules fit the existing `columns` JSON array without a schema migration.

Keep actual configuration in the gitignored `sheet-exports.local/` directory or
outside the checkout. Adding another partner means adding configuration and granting
Google access to its sheet, with no application deployment required.

## Preview before activating

Copy a template to a local configuration file and fill in the filter. You can preview
before the sheet exists, without registering the export or configuring Google access:

```bash
npm run sheets:preview -- --config=sheet-exports.local/export.json
npm run sheets:preview -- --config=sheet-exports.local/export.json --output /tmp/lead-export.json
```

The first command prints only counts, column keys, and source freshness. The second
writes the full dataset to a new file with owner-only permissions. Treat that file
as customer data. It refuses to overwrite an existing file. Neither command changes
the database or contacts Twenty/Google.

The common sheet-ready format is:

```json
{
  "version": 1,
  "exportId": "example-export",
  "source": { "object": "opportunities", "syncedAt": "2026-12-02T00:00:00.000Z" },
  "columns": ["opportunityId", "name", "stage"],
  "rows": [["synthetic-id", "Synthetic lead", "NEW_LEAD"]]
}
```

Cells are strings except numeric `sheet-datetime` columns; nulls become empty strings, multi-selects become comma-separated
values, and contact names/phones/emails are flattened. Date columns use their
configured display rules. Native update timestamps describe the source record; they do not control
which records are exported. Every run evaluates the current mirror, so changes to
tags or filters take effect even without a new opportunity `updatedAt`.

## Activate delivery

1. Run the additive configuration migration: `npm run sheets:migrate`. CI deployment
   also runs it. Do not use `prisma db push` against the shared database.
2. Enable the Google Sheets API in a Google Cloud project. Give a service account
   Editor access to each destination spreadsheet. Production uses the
   [AWS federation configuration](../DEPLOYMENT.md#google-sheets-authentication),
   stored outside the checkout, with `GOOGLE_APPLICATION_CREDENTIALS` pointing to it.
   The library obtains temporary credentials from the EC2 role and refreshes Google
   tokens automatically. Standard service-account credential files also work for
   other deployments; federation does not require a Google private key.
3. Choose a dedicated tab with an empty managed area, or existing headers matching
   the configured column keys exactly. Fill in `spreadsheetId` and numeric `sheetId`
   in the local configuration. Set that configuration's `enabled` to `true`.
4. Register/update it with `npm run sheets:configure -- sheet-exports.local/export.json`.
   You can then preview by ID: `npm run sheets:preview -- example-export`.
5. Set `CRM_SHEET_EXPORTS_ENABLED=true` in the server environment and restart the app.
   The next existing cron tick pushes all enabled exports. Subsequent configuration
   edits are read on the next run without a restart.

To pause one destination, register its configuration with `enabled: false`. To stop
all delivery, disable the global environment switch. Disabled delivery does not
read configuration or initialize Google credentials. The default column set omits
contact details; add approved fields explicitly for destinations that need them.

## Row ownership and removals

The exporter owns row 1's configured headers and columns A through the last configured
column. `opportunityId` identifies rows; existing rows can change position between
runs. Extra columns to the right, such as manual notes, are preserved when updating
a retained lead. Avoid editing/sorting managed rows during a push; filter views are
preferable for browsing a shared tab.

When a lead is deleted in the mirror or stops matching any condition, its entire
sheet row is removed, including that row's manual notes. An empty valid result removes
all lead rows and keeps the header. This behavior is intentional. Disabled exports
leave their sheets untouched. Closed leads remain unless a stage condition excludes
them. Upstream hard deletions appear when the existing mirror's reconciliation records
them; exports never query Twenty to override the database.

Unexpected headers, duplicate IDs, or populated rows without IDs stop the export
before writing. Extra manual columns must not use reserved export field names.
Removing a configured field does not silently turn its previously exported cells
into manual notes: the header check rejects that layout. To change the managed
column layout on a populated tab, prepare a new tab with the desired layout and
update the destination configuration; separately remove sensitive data from the
retired tab if its sharing or retention requirements have changed. For an append-only
column change on the same tab, pause the subscription, verify the added columns are
empty, explicitly append the new headers, then register the expanded column list and
resume. Existing rows and any unrelated manual columns must remain intact. The
publisher never silently accepts a changed populated layout.

Google writes use explicit string cells, preserving phone zeros and preventing
source strings beginning with `=` from becoming formulas. Updates/appends precede
bottom-up row deletions. Requests are grouped into bounded batches; there is no
automatic retry of a mutation whose result is uncertain. The next cron rereads the
sheet and reconciles by ID, including after partial writes or lost responses.
Both reads and writes address the numeric tab ID, so renaming a tab cannot redirect
the export to another tab that reuses its old title.

## Health and limits

The exporter reads its filtered projection in a repeatable-read, read-only database
transaction. It requires an `ok` opportunity checkpoint from the last 20 minutes and
no active mirror sync. Failed or incomplete sources leave sheets untouched. Notes,
tasks, and reminder errors do not invalidate an otherwise healthy opportunity mirror.

A renewable, owner-fenced lease in `sync_checkpoints` prevents overlapping exporters.
Each destination records status/error under `sheet-export:<id>`. Only successful
delivery advances its watermark. A failing destination does not undo CRM work or
stop other destinations; oldest-attempted destinations are tried first. `/sync`
returns per-export counts in `sheetExports` and HTTP 503/`partial` when delivery fails.
Logs/status contain error codes, not Google response bodies or exported lead data.

Initial bounds: 10,000 matched leads per export; 8 MiB each for the projected source
and flattened rows; 40,000 characters per cell; tabs up to 20,000 grid rows and
200 columns; 12 MiB per read response; 100 operations/roughly 1 MB per write batch;
30 seconds per Sheets HTTP request. The exporter checks a two-minute cycle budget
between requests/batches and retries unfinished work on the next cron tick. Exceeding
data limits fails visibly rather than truncating a dataset and deleting valid rows.

The ordinary Google Sheets API has no additional usage charge; quotas still apply.
See [Google Sheets limits](https://developers.google.com/workspace/sheets/api/limits)
and [service-account document access](https://developers.google.com/workspace/guides/create-credentials).
