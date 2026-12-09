CREATE TABLE IF NOT EXISTS incident_records (
  id BIGSERIAL PRIMARY KEY,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO incident_records (status) VALUES ('accepted'), ('pending'), ('completed');
CREATE VIEW incident_readonly AS SELECT id, status, created_at FROM incident_records;
CREATE ROLE ops_readonly LOGIN PASSWORD 'opsdemo-readonly-test';
GRANT CONNECT ON DATABASE opsdemo TO ops_readonly;
GRANT USAGE ON SCHEMA public TO ops_readonly;
GRANT SELECT ON incident_records, incident_readonly TO ops_readonly;
GRANT pg_monitor TO ops_readonly;
