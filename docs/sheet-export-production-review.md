# Sheet export release review

## Conversion-feed extension (2026-12-02)

The extension reuses the scheduler, publisher lease, private configuration and
keyless Sheets client. Review covered audit ingestion, persistent conversion
episodes, duplicate submissions, feed ownership, native dates and baseline import.

Findings addressed before release:

- GCLID alone cannot identify a retraction after requalification. Retractions now
  includes the original Conversion Time, approved during implementation.
- One invalid duplicate must not retract another valid submission. Validity is
  aggregated by exact GCLID; simultaneous stage events are processed together.
- Source updatedAt is not a qualification timestamp. Native audit happensAt takes
  precedence; fallback uses the poll observation clock and persists it.
- Delivery acknowledgements can be lost. The fenced DB ledger commits first;
  subsequent reconciliations preserve times and adjustment identities.
- Conversion tabs could collide with another subscription. Registration now
  serializes ownership checks across primary and auxiliary tabs.
- Retained leads that leave a filter must not newly qualify there. Current filter
  eligibility gates new qualifications; counted episodes still receive retractions.
- A CRM refresh between the leads and ledger snapshots must not mix source
  versions. Such a cycle fails before Sheets writes and retries.
- Real baseline click IDs, sheet IDs and partner values stay outside Git. New
  tables have RLS and revoke PUBLIC/anon/authenticated/service_role privileges.

Validation included transition/retry/privacy tests, the existing regression suite,
the isolated reminder harness (24 scenarios, no external fetches or messages),
Prisma validation, a dependency audit reporting zero advisories, and private CSV
validation covering all 43 prior uploads. A repository scan found no current
credentials, real destinations, partner names or baseline click IDs. Pattern
matches were existing synthetic test credentials.

The initial preview contained 50 active conversion episodes and one retraction.
These counts are a point-in-time check. Google Ads ingestion remains a separate
Marketing setup. See [conversion operations](google-ads-conversion-exports.md)
for provenance, baseline rules, bounded state, late-history failures and validation.

## Original exporter review

Reviewed on 2 December 2026 (Asia/Kolkata). Scope: the pending mirror-to-Sheets
exporter, live Twenty picklists, credentials/configuration, and deployment changes.
This report records pre-release checks; the GitHub Actions run for the release
commit is the deployment record.

## Findings fixed

| Finding | Fix and evidence |
| --- | --- |
| Legacy partner-specific source rules remained in intake, reminder drafts, and fixtures | Intake now reads both picklists from live Twenty metadata. Reminder draft choices use `CRM_REMINDER_WARM_LEAD_SOURCES`. The existing four production choices were copied from deployed code to the server's `.env` without printing their values. Synthetic fixtures contain no actual partner names. Live metadata validated both fields. |
| Resolving a tab ID to a title before reading could read a replacement tab after a rename | Reads and writes both use numeric tab IDs. Response range bounds are validated. Regression tests cover rename/reuse and mismatched IDs. A live worker check caught Google's omitted default `sheetId=0`; a regression now covers that encoding. |
| Large projections or complex cells could exceed the shared worker's memory budget | The database bounds the projected dataset to 8 MiB before transfer, and the renderer checks its output size and every cell's length. Row overflow fails before sheet reads or deletions. |
| Reducing configured columns could leave old exported fields treated as manual notes | Extra headers cannot use reserved export field names; changing a populated layout requires a new tab. A regression checks previously exported contact data. Retired tabs require explicit retention cleanup. |
| RFQ errors could log provider bodies, contact details, or sensitive error text | Error logs and responses now contain a bounded status and generic message. Tests inject sensitive provider data and verify it is absent. |
| Deployment logged SSH key details and trusted a fresh unauthenticated host scan | Removed key output; validate without printing. Pin the independently verified host key in GitHub's `EC2_KNOWN_HOSTS` secret and require strict checking. Five isolated setup scenarios pass with no key content in output. |
| Dependency audit reported critical/high HTTP-stack advisories and vulnerable Prisma tooling dependencies | Updated compatible dependencies in the lockfile. Scoped overrides retain Prisma 6.19.3 while using `deepmerge-ts` 8.0.0 and `effect` 3.22.1. Prisma validation/generation, regressions, and reminder dry runs pass. Full `npm audit` reports zero advisories at review time. |

Prisma's overrides address the upstream
[recursive-merge advisory](https://github.com/advisories/GHSA-ggr8-5vv4-36mx) and
[template-literal advisory](https://github.com/advisories/GHSA-7589-6fvf-x4pw).
Remove the overrides when a compatible Prisma release includes patched packages,
after repeating validation. CI verifies Node 20 and 22 and rejects high/critical
dependency advisories before deployment.

## Verification

- All 12 files in `npm test` pass, including SQL injection, private table grants,
  stale/failed source protection, lease fencing, partial-write recovery, unchanged
  rows, removals, reserved headers, and formula-safe string cells.
- Prisma schema validation and client generation pass with the release lockfile.
- The existing reminder end-to-end harness passes all 24 scenarios with zero
  external fetch attempts and zero real messages.
- The real EC2 worker reads both shared empty destination tabs using the reviewed
  client and `AwsClient`. Both report Editor capability. The diagnostic blocks
  sheet mutations, omits identifiers and cell values from output, and removes its
  temporary dependencies/files afterward.
- Eight workflow shell blocks parse; valid, invalid, and missing SSH key and
  known-host configurations behave as expected. Key files have mode `0600`.
- Secret checks cover current `.env` secret values and common credential formats
  without displaying values. Matches were synthetic test tokens and disposable
  local database URLs. Actual sheet IDs, URLs, titles, and partner names are checked
  separately against the release tree. Local credential files, operational export
  configuration, and rendered customer data stay outside tracked source.

Cloud resource IDs and the service-account email in the setup documentation are
identifiers, not credentials. This release removes legacy partner literals from
the current tree; it does not rewrite previously published Git history. The
earlier history check covered 200 locally available file blobs across 36 commits
and detected no actual credential material with those checks. These are scoped
checks, not a guarantee about every external log or historic credential.

## Release and activation conditions

The release is intended to deploy with `CRM_SHEET_EXPORTS_ENABLED=false`, an empty
private configuration table, and no sheet writes. The additive migration enables
RLS and revokes access for `PUBLIC`, `anon`, `authenticated`, and `service_role`.
The production environment retains existing reminder behavior.

Before enabling delivery, finalize columns/filters, register destination tabs in
private configuration, preview the mirror results, and verify the first cron run.
Read access and Editor capability have been verified; actual Google writes and
range protections have not been tested. Concurrent manual row edits/sorts during
a push remain unsupported. Destination changes do not erase retired sheets.

This is not an application-wide production security sign-off. Two pre-existing
deployment gaps observed during review remain outside this export change:
`POST /rfq` has no application authentication, and the current Caddy configuration
serves the app over public HTTP. Restrict/authenticate intake and coordinate HTTPS
with existing callers as a separate rollout; changing those contracts silently
would interrupt existing integrations. The exporter adds no public data endpoint
and sends its Google requests over HTTPS.
