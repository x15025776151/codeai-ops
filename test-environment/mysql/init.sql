CREATE TABLE IF NOT EXISTS incident_records (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  status VARCHAR(32) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO incident_records (status) VALUES ('accepted'), ('pending'), ('completed');
CREATE USER IF NOT EXISTS 'ops_readonly'@'%' IDENTIFIED BY 'opsdemo-readonly-test';
GRANT SELECT, SHOW VIEW ON opsdemo.* TO 'ops_readonly'@'%';
GRANT PROCESS ON *.* TO 'ops_readonly'@'%';
GRANT SELECT ON performance_schema.* TO 'ops_readonly'@'%';
CREATE VIEW incident_readonly AS SELECT id, status, created_at FROM incident_records;
