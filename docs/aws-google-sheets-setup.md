# AWS → Google Sheets setup record

Recorded on **2 December 2026, Asia/Kolkata** (1 December 2026 UTC).

AWS-to-Google authentication is configured and has been tested on the production
CRM instance. The worker can read both shared destination spreadsheets and reports
Editor access on both. At the initial authentication check, the sheet exporter
was a local code change awaiting deployment and destination configuration.
`CRM_SHEET_EXPORTS_ENABLED` was set to `false` for that initial deployment. Later
subscription activation is managed through the private files and database rows
described in [sheet exports](sheet-exports.md#configuration).

This records the changes actually applied. See [sheet exports](sheet-exports.md)
for the export interface and [deployment](../DEPLOYMENT.md) for routine operations.
The subsequent [production review](sheet-export-production-review.md) records
release fixes and validation separately from this initial authentication setup.

## Local Google Cloud CLI

- Installed Google Cloud CLI **594.0.1** under
  `/home/rs0125/.local/share/google-cloud-sdk`.
- Added `/home/rs0125/.local/bin/gcloud` as a symlink to its executable. That
  directory was already on `PATH`; no shell profile change was required.
- Used Google's official `google-cloud-cli-linux-x86_64.tar.gz` archive and
  verified its published SHA-256 before installation:
  `c6fdba4cb1551b0da7c1d744eb0dfaf68b59861238d6a6b5ef6bad1ba596b567`.
- Disabled usage reporting during installation and verified `gcloud version`.
- The operator completed browser authorization with `gcloud auth login` and
  selected `wareongo-context-engine`. That operator login is for administration;
  production authenticates through its EC2 role.

## AWS changes applied

| Item | Value |
| --- | --- |
| AWS account | `111206816712` |
| Region | `ap-south-1` |
| Existing CRM instance | `i-05dd21da0daf7d078` (`crm-automations`) |
| Created IAM role | `crm-automations-sheets` |
| Role ARN | `arn:aws:iam::111206816712:role/crm-automations-sheets` |
| Created instance profile | `crm-automations-sheets` |
| Profile association | `iip-assoc-04cf36dc8ea717cba` |

The instance had no IAM instance profile before this setup. Using the AWS CLI, I
created the role and profile, added the role to the profile, and attached the
profile to the running CRM instance. The final association state was `associated`.
Both resources have the tags `Application=crm-automations` and
`Purpose=google-sheets-federation`.

The role's trust policy is:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "ec2.amazonaws.com" },
    "Action": "sts:AssumeRole"
  }]
}
```

The role has **zero attached AWS permission policies and zero inline policies**.
It supplies an identity for Google federation; it does not grant access to AWS
resources. EC2 already required IMDSv2 (`HttpTokens=required`), so the generated
Google configuration uses IMDSv2. No instance restart was needed.

The AWS operations were `iam create-role`, `iam create-instance-profile`,
`iam add-role-to-instance-profile`, and `ec2 associate-iam-instance-profile`.

## Google Cloud changes applied

| Item | Value |
| --- | --- |
| Project ID | `wareongo-context-engine` |
| Project number | `703434291636` |
| Existing service account reused | `sheets-automation@wareongo-context-engine.iam.gserviceaccount.com` |
| Created workload identity pool | `crm-sheets`, location `global` |
| Created AWS provider | `aws-ec2` |
| Provider AWS account | `111206816712` |
| Attribute mapping | `google.subject=assertion.arn` |

The service account had already been created by the operator. The following APIs
were enabled with `gcloud services enable`:

- `iam.googleapis.com`
- `sts.googleapis.com`
- `iamcredentials.googleapis.com`
- `sheets.googleapis.com`
- `cloudresourcemanager.googleapis.com`
- `drive.googleapis.com` — added later to discover and inspect the spreadsheets
  shared with the worker. The exporter itself uses the Sheets API.

The pool and provider were created with `gcloud iam workload-identity-pools create`
and `gcloud iam workload-identity-pools providers create-aws`. The provider is
`ACTIVE` and has this exact attribute condition:

```text
assertion.arn == 'arn:aws:sts::111206816712:assumed-role/crm-automations-sheets/i-05dd21da0daf7d078'
```

Using `gcloud iam service-accounts add-iam-policy-binding`, I granted
`roles/iam.workloadIdentityUser` on the Sheets service account to exactly:

```text
principal://iam.googleapis.com/projects/703434291636/locations/global/workloadIdentityPools/crm-sheets/subject/arn:aws:sts::111206816712:assumed-role/crm-automations-sheets/i-05dd21da0daf7d078
```

Both the provider condition and the service-account binding restrict access to
this instance and role. A replacement instance, or a renamed role, requires
updating both restrictions.

The organization policy blocking service-account key creation was left in place.
No service-account private key was created, and no personal Google credential
was copied to the server.

## Server configuration installed

Generated the federation configuration with:

```bash
gcloud iam workload-identity-pools create-cred-config \
  projects/703434291636/locations/global/workloadIdentityPools/crm-sheets/providers/aws-ec2 \
  --service-account=sheets-automation@wareongo-context-engine.iam.gserviceaccount.com \
  --aws --enable-imdsv2 \
  --output-file=/tmp/crm-sheets-federation/google-aws-federation.json
```

Validated that it is an `external_account` configuration with the expected
provider, Google token endpoint, service-account impersonation endpoint, and
IMDSv2 endpoint, and contains no `private_key` field. Then installed it at:

```text
/home/ec2-user/.config/crm-automations/google-aws-federation.json
```

The file is owned by `ec2-user`, has mode `0600`, and lives outside the Git
checkout. It contains authentication configuration, not an access token or
private key. The existing containing directory also holds other files, so its
permissions were left unchanged.

Added these two settings to `/home/ec2-user/app/.env`, preserving the existing
settings and replacing the file atomically:

```dotenv
GOOGLE_APPLICATION_CREDENTIALS=/home/ec2-user/.config/crm-automations/google-aws-federation.json
CRM_SHEET_EXPORTS_ENABLED=false
```

The running app was not restarted during authentication setup. The configured
path is loaded when the exporter is deployed and the app loads its environment.

## Why temporary credentials work in production

1. EC2 supplies renewable AWS role credentials through its metadata service.
2. `google-auth-library` uses those credentials to authenticate to Google Security
   Token Service through the configured workload identity provider.
3. The allowed identity impersonates the dedicated service account and obtains a
   Google access token with the Sheets scope.
4. The library refreshes credentials as needed for later requests.

The tokens are short-lived; the role, trust configuration, and credential file
persist. This is intended to run unattended. The operator's `gcloud` login is not
part of the production authentication chain.

## Verification performed

- AWS reported the instance profile as `associated`.
- `aws sts get-caller-identity` run on EC2 returned the exact assumed-role ARN
  used in the provider condition above.
- AWS policy queries confirmed the role has no attached or inline resource
  policies. Google reported the provider as `ACTIVE`, with the expected condition.
- Installed the exporter's pinned `google-auth-library@10.9.1` into a temporary
  EC2 directory, separate from the running app's dependencies.
- The test removed static AWS key variables from its own process to exercise
  EC2 metadata credentials, and confirmed that the auth client was `AwsClient`.
- Obtained a token through the configured service-account impersonation endpoint.
  Google's token-info response confirmed the scope
  `https://www.googleapis.com/auth/spreadsheets` and approximately **3,600 seconds**
  of validity. Access tokens and AWS credentials were not printed or saved.
- Repeated the check using the installed credential path read from the server's
  `.env`; it passed.
- The CRM's `http://127.0.0.1:3000/health` returned HTTP **200** after setup.
- Removed the temporary authentication-test dependencies and files after testing.

After the operator shared two destination spreadsheets, I ran a separate read-only
check on EC2 using the same installed federation configuration:

- Obtained a temporary token with `drive.metadata.readonly` scope to discover
  the spreadsheets shared with the worker. This scope was only used by the
  diagnostic; the application's configured scope remains `spreadsheets`.
- Google Drive listed exactly **two** spreadsheets and reported `canEdit=true`
  for both.
- Using the production Sheets scope, the Sheets API successfully returned both
  workbooks' metadata. Each has a `Sheet1` GRID tab with `sheetId=0`, 1,000 rows,
  and 26 columns.
- Read metadata only; no cells were edited. Spreadsheet titles, IDs, and partner
  names were kept out of tracked source and this record.
- Removed the temporary spreadsheet-access diagnostic and its dependencies after
  verification.

This verifies readable workbooks and file-level Editor capability. It does not
exercise a write or establish whether future cell/range protections permit every
planned export operation.

## Configuration and secret review

Reviewed the tracked files and non-ignored pending changes, plus **200 file blobs
across 36 commits available in local Git history**. Checks searched for common
credential formats and for exact current secret values from the local `.env`,
without printing those values. The pattern matches were synthetic test keys and
disposable local database URLs; no actual credential material was detected by
these checks. This is a scoped review, not a guarantee about external CI logs or
history that is not present locally.

The deployment documentation includes cloud resource IDs, the service-account
email, and server paths. Those are infrastructure identifiers and do not grant
access by themselves. Actual destination configuration and partner filter values
belong outside tracked source; no real partner name or roster was added.

During the review I also made these local changes:

- Expanded `.gitignore` to cover environment-file variants, common private-key
  extensions, local AWS/Google credential directories, credential JSON files, and
  the generated federation configuration filenames. `.env.example` remains
  trackable, and `sheet-exports.local/` remains ignored.
- Removed deployment debug output that printed SSH key-file lines and key
  metadata. The workflow now checks for required settings, writes the key with
  restrictive permissions, and validates its format without logging key contents.
- Kept the exporter's existing sanitized error reporting and explicit opt-in
  preview-file behavior. Credentials are loaded by path rather than embedded in
  application code or the export configuration table.

Parsed all seven workflow shell blocks successfully. Isolated SSH setup checks
passed for a valid key, an invalid key, and an unavailable host. They confirmed
mode `0600` for the key file and that key contents were absent from the output.
These checks preceded the final release review. That review additionally pinned
the deployment host key and tested the updated workflow; see the linked report.

## Remaining activation work

The shared exporter and dynamic upstream channel-partner handling were implemented
locally at this setup stage; see [sheet exports](sheet-exports.md) and the application
changes. The production checkout did not yet contain the exporter or its Google
authentication dependency at the time of the authentication check.

To activate delivery:

1. Finalize the export columns and filters for the two discovered spreadsheets,
   and register their tab IDs. The operator has already granted Editor access.
   Store actual destination configuration outside tracked source.
2. Deploy the application changes and run the additive `npm run sheets:migrate`
   migration. Neither the deployment nor the production migration was performed
   as part of this authentication setup.
3. Register and preview the destination configurations against the synced database.
4. Enable the intended configurations, set `CRM_SHEET_EXPORTS_ENABLED=true`, and
   reload the app through the normal deployment/runtime procedure.
5. Verify the first existing cron run. Leads that stop matching a filter are
   removed from the destination tab, as requested.

No spreadsheet writes were performed during the authentication setup. A new
channel-partner export uses the same worker and adds configuration and sharing;
it does not need a new AWS role, identity provider, or partner-specific code.

## References

- [Google: AWS workload identity federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-other-clouds)
- [Google: CLI installation](https://docs.cloud.google.com/sdk/docs/install-sdk)
- [AWS: EC2 roles](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_switch-role-ec2.html)
