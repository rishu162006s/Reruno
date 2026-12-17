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
