-- Until 1.1.0 the text of a provider's error was stored as received, and it could quote the prompt.
UPDATE request_logs SET error_message = 'HTTP ' || status_code WHERE error_message IS NOT NULL;
UPDATE request_logs SET adaptation_meta = json_remove(adaptation_meta, '$.failover_history') WHERE json_valid(adaptation_meta);
UPDATE upstream_keys SET last_error = NULL;
