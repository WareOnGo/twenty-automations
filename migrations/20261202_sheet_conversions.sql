-- Private state and native stage audit; no destinations or customer data seeded.
ALTER TABLE public.crm_sheet_exports ADD COLUMN options jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(options)='object');
-- statement-breakpoint
CREATE TABLE public.crm_stage_events (
  event_id text PRIMARY KEY,
  opportunity_id text NOT NULL,
  from_stage text,
  to_stage text NOT NULL,
  happened_at timestamptz NOT NULL,
  source_updated_at timestamptz NOT NULL
);
-- statement-breakpoint
CREATE INDEX crm_stage_events_lead_time_idx ON public.crm_stage_events(opportunity_id,happened_at,event_id);
-- statement-breakpoint
CREATE TABLE public.crm_sheet_conversion_state (
  export_id text PRIMARY KEY REFERENCES public.crm_sheet_exports(id),
  state jsonb NOT NULL CHECK (jsonb_typeof(state)='object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- statement-breakpoint
ALTER TABLE public.crm_stage_events ENABLE ROW LEVEL SECURITY;
-- statement-breakpoint
ALTER TABLE public.crm_sheet_conversion_state ENABLE ROW LEVEL SECURITY;
-- statement-breakpoint
REVOKE ALL ON public.crm_stage_events,public.crm_sheet_conversion_state FROM PUBLIC,anon,authenticated,service_role;
-- statement-breakpoint
COMMENT ON TABLE public.crm_sheet_conversion_state IS 'wareongo.crm-sheet-conversions.v1: private durable conversion episodes';
