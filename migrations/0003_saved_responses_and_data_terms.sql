-- Complete model answers, one per logged request, encrypted with CAPY_MASTER_KEY.
-- They follow their log row: pruning or clearing the log removes them.
CREATE TABLE saved_responses (
	log_id text PRIMARY KEY NOT NULL,
	content text NOT NULL,
	created_at integer NOT NULL,
	FOREIGN KEY (log_id) REFERENCES request_logs(id) ON DELETE CASCADE
);
-- Per CapyKey switch: 1 = keep the answers of this app, 0 = keep only the numbers.
ALTER TABLE virtual_keys ADD COLUMN save_responses integer DEFAULT 1 NOT NULL;
-- Whether the provider may train on the data sent with this key: 'yes', 'no' or 'unknown'.
-- Only the administrator knows it, so nothing is assumed.
ALTER TABLE upstream_keys ADD COLUMN data_training text DEFAULT 'unknown' NOT NULL;
-- 1 = a failed try that was followed by another one: shown in the log, not counted as a request.
ALTER TABLE request_logs ADD COLUMN is_attempt integer DEFAULT 0 NOT NULL;
