-- Configuration only. No partner names, destination IDs, or credentials are seeded.
CREATE TABLE public.crm_sheet_exports (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  enabled boolean NOT NULL DEFAULT false,
  spreadsheet_id text,
  sheet_id integer CHECK (sheet_id >= 0),
  filters jsonb NOT NULL CHECK (jsonb_typeof(filters) = 'array'),
  columns jsonb NOT NULL CHECK (jsonb_typeof(columns) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (spreadsheet_id, sheet_id),
  CHECK (NOT enabled OR (spreadsheet_id IS NOT NULL AND sheet_id IS NOT NULL))
);
-- statement-breakpoint
ALTER TABLE public.crm_sheet_exports ENABLE ROW LEVEL SECURITY;
-- statement-breakpoint
REVOKE ALL ON public.crm_sheet_exports FROM PUBLIC,anon,authenticated,service_role;
-- statement-breakpoint
COMMENT ON TABLE public.crm_sheet_exports IS 'wareongo.crm-sheet-exports.v1: private mirror-to-sheet export configuration';
