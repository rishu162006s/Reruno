CREATE TABLE IF NOT EXISTS workflow_runs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  installation_id BIGINT NOT NULL,
  repository_id BIGINT NOT NULL,
  repository_full_name TEXT NOT NULL,
  github_run_id BIGINT NOT NULL,
  workflow_id BIGINT,
  run_number INTEGER,
  run_attempt INTEGER NOT NULL,
  workflow_name TEXT,
  branch TEXT,
  commit_sha TEXT NOT NULL,
  event_name TEXT,
  status TEXT NOT NULL,
  conclusion TEXT NOT NULL,
  run_url TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  duration_ms BIGINT CHECK (duration_ms IS NULL OR duration_ms >= 0),
  tests_total INTEGER CHECK (tests_total IS NULL OR tests_total >= 0),
  tests_passed INTEGER CHECK (tests_passed IS NULL OR tests_passed >= 0),
  tests_failed INTEGER CHECK (tests_failed IS NULL OR tests_failed >= 0),
  tests_skipped INTEGER CHECK (tests_skipped IS NULL OR tests_skipped >= 0),
  tests_errors INTEGER CHECK (tests_errors IS NULL OR tests_errors >= 0),
  tests_duration_ms BIGINT CHECK (tests_duration_ms IS NULL OR tests_duration_ms >= 0),
  report_status TEXT NOT NULL CHECK (report_status IN ('available', 'missing', 'invalid')),
  delivery_id TEXT NOT NULL,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (tests_total IS NULL AND tests_passed IS NULL AND tests_failed IS NULL AND
      tests_skipped IS NULL AND tests_errors IS NULL)
    OR
    (tests_total = tests_passed + tests_failed + tests_skipped AND tests_errors <= tests_failed)
  ),
  UNIQUE (installation_id, repository_id, github_run_id, run_attempt)
);

CREATE INDEX IF NOT EXISTS workflow_runs_repository_completed_idx
  ON workflow_runs (lower(repository_full_name), installation_id, completed_at DESC);

CREATE TABLE IF NOT EXISTS junit_reports (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workflow_run_id BIGINT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  artifact_id BIGINT NOT NULL,
  artifact_name TEXT NOT NULL,
  file_name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  xml_content TEXT NOT NULL,
  tests_total INTEGER NOT NULL CHECK (tests_total >= 0),
  tests_passed INTEGER NOT NULL CHECK (tests_passed >= 0),
  tests_failed INTEGER NOT NULL CHECK (tests_failed >= 0),
  tests_skipped INTEGER NOT NULL CHECK (tests_skipped >= 0),
  tests_errors INTEGER NOT NULL CHECK (tests_errors >= 0),
  duration_ms BIGINT CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (tests_total = tests_passed + tests_failed + tests_skipped),
  CHECK (tests_errors <= tests_failed),
  UNIQUE (workflow_run_id, artifact_id, file_name)
);

CREATE INDEX IF NOT EXISTS junit_reports_workflow_run_idx
  ON junit_reports (workflow_run_id, id);

CREATE TABLE IF NOT EXISTS junit_test_cases (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id BIGINT NOT NULL REFERENCES junit_reports(id) ON DELETE CASCADE,
  suite_name TEXT,
  class_name TEXT,
  test_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'skipped')),
  duration_ms BIGINT CHECK (duration_ms IS NULL OR duration_ms >= 0),
  failure_kind TEXT CHECK (failure_kind IS NULL OR failure_kind IN ('failure', 'error')),
  failure_type TEXT,
  failure_message TEXT,
  failure_details TEXT
);

CREATE INDEX IF NOT EXISTS junit_test_cases_report_status_idx
  ON junit_test_cases (report_id, status);

CREATE INDEX IF NOT EXISTS junit_test_cases_report_identity_idx
  ON junit_test_cases (report_id, suite_name, class_name, test_name);

CREATE TABLE IF NOT EXISTS test_suspect_detections (
  workflow_run_id BIGINT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  test_key TEXT NOT NULL,
  suite_name TEXT,
  class_name TEXT,
  test_name TEXT NOT NULL,
  score SMALLINT NOT NULL CHECK (score BETWEEN 0 AND 100),
  observation_count INTEGER NOT NULL CHECK (observation_count >= 0),
  evidence JSONB NOT NULL,
  analyzed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workflow_run_id, test_key)
);

CREATE INDEX IF NOT EXISTS test_suspect_detections_run_score_idx
  ON test_suspect_detections (workflow_run_id, score DESC);

CREATE TABLE IF NOT EXISTS investigation_quota_buckets (
  installation_id BIGINT PRIMARY KEY,
  capacity INTEGER NOT NULL DEFAULT 50 CHECK (capacity = 50),
  available_tokens INTEGER NOT NULL DEFAULT 50 CHECK (available_tokens BETWEEN 0 AND capacity),
  refill_interval_seconds INTEGER NOT NULL DEFAULT 7200 CHECK (refill_interval_seconds = 7200),
  last_refill_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS investigation_jobs (
  packet_id UUID PRIMARY KEY,
  installation_id BIGINT NOT NULL REFERENCES investigation_quota_buckets(installation_id),
  packet JSONB NOT NULL,
  probability DOUBLE PRECISION NOT NULL CHECK (probability BETWEEN 0 AND 1),
  model_version TEXT NOT NULL,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 1000),
  status TEXT NOT NULL CHECK (status IN ('waiting_for_quota', 'queued', 'leased', 'completed', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  next_refill_at TIMESTAMPTZ,
  admitted_at TIMESTAMPTZ,
  dispatched_at TIMESTAMPTZ,
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ
);

ALTER TABLE investigation_jobs ADD COLUMN IF NOT EXISTS lease_owner TEXT;
ALTER TABLE investigation_jobs ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;
ALTER TABLE investigation_jobs DROP CONSTRAINT IF EXISTS investigation_jobs_status_check;
ALTER TABLE investigation_jobs ADD CONSTRAINT investigation_jobs_status_check
  CHECK (status IN ('waiting_for_quota', 'queued', 'leased', 'completed', 'failed'));

CREATE INDEX IF NOT EXISTS investigation_jobs_waiting_idx
  ON investigation_jobs (installation_id, probability DESC, created_at, packet_id)
  WHERE status = 'waiting_for_quota';

CREATE INDEX IF NOT EXISTS investigation_jobs_dispatch_idx
  ON investigation_jobs (created_at, packet_id)
  WHERE status = 'queued' AND dispatched_at IS NULL;

CREATE INDEX IF NOT EXISTS investigation_jobs_expired_lease_idx
  ON investigation_jobs (lease_expires_at)
  WHERE status = 'leased';

CREATE TABLE IF NOT EXISTS rerun_campaigns (
  packet_id UUID PRIMARY KEY REFERENCES investigation_jobs(packet_id),
  stage TEXT NOT NULL CHECK (stage IN ('baseline', 'extended_baseline', 'perturbation', 'completed', 'failed')),
  baseline_target INTEGER NOT NULL CHECK (baseline_target > 0),
  extended_baseline_target INTEGER NOT NULL CHECK (extended_baseline_target >= 0),
  perturbation_target INTEGER NOT NULL CHECK (perturbation_target >= 0),
  baseline_attempts INTEGER NOT NULL DEFAULT 0 CHECK (baseline_attempts >= 0),
  baseline_failures INTEGER NOT NULL DEFAULT 0 CHECK (baseline_failures >= 0),
  extended_baseline_attempts INTEGER NOT NULL DEFAULT 0 CHECK (extended_baseline_attempts >= 0),
  extended_baseline_failures INTEGER NOT NULL DEFAULT 0 CHECK (extended_baseline_failures >= 0),
  perturbation_attempts INTEGER NOT NULL DEFAULT 0 CHECK (perturbation_attempts >= 0),
  original_failure_fingerprint TEXT,
  outcome TEXT,
  outcome_reason TEXT,
  confidence TEXT CHECK (confidence IS NULL OR confidence IN ('confirmed', 'suspected')),
  suspected_cause TEXT,
  confirmed_cause TEXT,
  diagnosis_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rerun_executions (
  id UUID PRIMARY KEY,
  packet_id UUID NOT NULL REFERENCES investigation_jobs(packet_id),
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  worker_id TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'baseline' CHECK (stage IN ('baseline', 'extended_baseline', 'perturbation')),
  perturbation_arm TEXT,
  perturbation_config JSONB,
  status TEXT NOT NULL CHECK (status IN (
    'running', 'passed', 'failed', 'timed_out', 'oom_killed', 'resource_limited',
    'infrastructure_failed', 'setup_failed', 'unsupported', 'abandoned'
  )),
  repository_full_name TEXT,
  commit_sha TEXT,
  test_name TEXT,
  test_command TEXT,
  lockfile_name TEXT,
  lockfile_sha256 TEXT,
  package_json_sha256 TEXT,
  image_cache_key TEXT,
  dependency_image TEXT,
  node_version TEXT,
  npm_version TEXT,
  dependencies JSONB,
  exit_code INTEGER,
  duration_ms BIGINT CHECK (duration_ms IS NULL OR duration_ms >= 0),
  output_excerpt TEXT,
  output_truncated BOOLEAN NOT NULL DEFAULT FALSE,
  killed_by_limit BOOLEAN NOT NULL DEFAULT FALSE,
  kill_reason TEXT,
  reproduced_original_failure BOOLEAN,
  failure_signature_hash TEXT,
  failure_type TEXT,
  failure_message TEXT,
  stack_trace TEXT,
  execution_config JSONB,
  error_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  UNIQUE (packet_id, attempt_number)
);

ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS stage TEXT NOT NULL DEFAULT 'baseline';
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS perturbation_arm TEXT;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS perturbation_config JSONB;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS output_truncated BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS killed_by_limit BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS kill_reason TEXT;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS reproduced_original_failure BOOLEAN;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS execution_config JSONB;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS package_json_sha256 TEXT;
ALTER TABLE rerun_campaigns ADD COLUMN IF NOT EXISTS outcome_reason TEXT;
ALTER TABLE rerun_campaigns ADD COLUMN IF NOT EXISTS confidence TEXT;
ALTER TABLE rerun_campaigns ADD COLUMN IF NOT EXISTS suspected_cause TEXT;
ALTER TABLE rerun_campaigns ADD COLUMN IF NOT EXISTS confirmed_cause TEXT;
ALTER TABLE rerun_campaigns ADD COLUMN IF NOT EXISTS diagnosis_evidence JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE rerun_campaigns ALTER COLUMN diagnosis_evidence SET DEFAULT '{}'::jsonb;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS failure_signature_hash TEXT;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS failure_type TEXT;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS failure_message TEXT;
ALTER TABLE rerun_executions ADD COLUMN IF NOT EXISTS stack_trace TEXT;
ALTER TABLE rerun_executions DROP CONSTRAINT IF EXISTS rerun_executions_stage_check;
ALTER TABLE rerun_executions ADD CONSTRAINT rerun_executions_stage_check
  CHECK (stage IN ('baseline', 'extended_baseline', 'perturbation'));
ALTER TABLE rerun_executions DROP CONSTRAINT IF EXISTS rerun_executions_status_check;
ALTER TABLE rerun_executions ADD CONSTRAINT rerun_executions_status_check CHECK (status IN (
  'running', 'passed', 'failed', 'timed_out', 'oom_killed', 'resource_limited',
  'infrastructure_failed', 'setup_failed', 'unsupported', 'abandoned'
));

CREATE INDEX IF NOT EXISTS rerun_executions_packet_started_idx
  ON rerun_executions (packet_id, started_at DESC);
CREATE INDEX IF NOT EXISTS rerun_executions_campaign_arm_idx
  ON rerun_executions (packet_id, stage, perturbation_arm)
  WHERE perturbation_arm IS NOT NULL;

CREATE TABLE IF NOT EXISTS rerun_failure_clusters (
  packet_id UUID NOT NULL REFERENCES rerun_campaigns(packet_id) ON DELETE CASCADE,
  signature_hash TEXT NOT NULL,
  failure_type TEXT,
  failure_message TEXT NOT NULL,
  stack_trace TEXT NOT NULL DEFAULT '',
  occurrences INTEGER NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (packet_id, signature_hash)
);
