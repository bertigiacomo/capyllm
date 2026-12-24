PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at INTEGER NOT NULL
    );
INSERT INTO users VALUES('user-admin','admin@example.com','admin',1762700000000);
CREATE TABLE passkey_credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      device_type TEXT,
      backed_up INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      created_at INTEGER NOT NULL
    );
INSERT INTO passkey_credentials VALUES('cred-1','user-admin','cHVibGljLWtleQ',3,'multiDevice',1,'["internal"]',1762700000000);
CREATE TABLE user_invites (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      token TEXT UNIQUE NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at INTEGER NOT NULL
    );
INSERT INTO user_invites VALUES('inv-1','dev@example.com','user','invite-token-1',1762786400000,NULL,1762700000000);
CREATE TABLE pools (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      description TEXT,
      budget_type TEXT NOT NULL DEFAULT 'tokens',
      budget_cadence TEXT NOT NULL DEFAULT 'daily',
      budget_limit REAL DEFAULT 0,
      current_spend_tokens INTEGER NOT NULL DEFAULT 0,
      current_spend_usd REAL NOT NULL DEFAULT 0,
      spend_reset_at INTEGER NOT NULL DEFAULT 0,
      allow_cross_model_fallback INTEGER NOT NULL DEFAULT 0,
      reasoning_policy TEXT NOT NULL DEFAULT 'inherit',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
INSERT INTO pools VALUES('pool-main','main','Primary pool','tokens','daily',1000000.0,1234,0.5,0,1,'inherit',1762700000000,1762700000000);
INSERT INTO pools VALUES('pool-free','free','Free tier pool','usd','monthly',5.0,0,0.0,0,0,'low',1762700000000,1762700000000);
CREATE TABLE upstream_keys (
      id TEXT PRIMARY KEY,
      pool_id TEXT,
      provider TEXT NOT NULL,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      encrypted_key TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      cooldown_until INTEGER DEFAULT 0,
      fail_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      discovered_models TEXT,
      api_schema TEXT NOT NULL DEFAULT 'chat_completions',
      supported_schemas TEXT NOT NULL DEFAULT '["chat_completions","responses","embeddings","decision"]',
      custom_schema_config TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    , is_free_tier INTEGER NOT NULL DEFAULT 0, daily_token_limit INTEGER NOT NULL DEFAULT 0, current_daily_tokens INTEGER NOT NULL DEFAULT 0, daily_tokens_reset_at INTEGER NOT NULL DEFAULT 0, budget_type TEXT NOT NULL DEFAULT 'tokens', budget_cadence TEXT NOT NULL DEFAULT 'daily', budget_limit REAL DEFAULT 0, current_spend_tokens INTEGER NOT NULL DEFAULT 0, current_spend_usd REAL NOT NULL DEFAULT 0, spend_reset_at INTEGER NOT NULL DEFAULT 0);
INSERT INTO upstream_keys VALUES('up-openai',NULL,'openai','OpenAI prod','https://api.openai.com/v1','HIVJyaePZVkOPuyN:8eWioZLqpJwiLjMaglGI6A:1L7_7JYcZlnCoWeUyg04_wo',1,0,0,NULL,'["model-a","model-b"]','chat_completions','["chat_completions","responses","embeddings","decision"]',NULL,1762700000000,1762700000000,0,0,0,0,'tokens','daily',0.0,0,0.0,0);
INSERT INTO upstream_keys VALUES('up-groq','pool-free','groq','Groq free','https://api.groq.com/openai/v1','6y8Q9bG4I9V7570P:EDFh6syxdIlfRY49wqly-g:LNvhzHHz8QKreuQeO9DOAQ',1,0,2,'HTTP 429','["model-a","model-b"]','chat_completions','["chat_completions","responses","embeddings","decision"]',NULL,1762700000000,1762700000000,1,0,0,0,'tokens','daily',0.0,0,0.0,0);
CREATE TABLE pool_routes (
      id TEXT PRIMARY KEY,
      pool_id TEXT NOT NULL REFERENCES pools(id) ON DELETE CASCADE,
      upstream_key_id TEXT NOT NULL REFERENCES upstream_keys(id) ON DELETE CASCADE,
      priority INTEGER NOT NULL DEFAULT 0,
      model_pattern TEXT NOT NULL DEFAULT '*',
      token_limit INTEGER NOT NULL DEFAULT 0,
      current_tokens INTEGER NOT NULL DEFAULT 0,
      cost_limit REAL NOT NULL DEFAULT 0,
      current_cost REAL NOT NULL DEFAULT 0,
      reasoning_effort TEXT,
      created_at INTEGER NOT NULL
    );
INSERT INTO pool_routes VALUES('route-1','pool-main','up-openai',0,'gpt-*',500000,1200,0.0,0.0,NULL,1762700000000);
INSERT INTO pool_routes VALUES('route-2','pool-main','up-groq',1,'*',0,0,0.0,0.0,'low',1762700000000);
CREATE TABLE virtual_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT UNIQUE NOT NULL,
      key_prefix TEXT NOT NULL,
      pool_id TEXT REFERENCES pools(id) ON DELETE SET NULL,
      rate_limit_rpm INTEGER DEFAULT 0,
      budget_type TEXT NOT NULL DEFAULT 'usd',
      budget_cadence TEXT NOT NULL DEFAULT 'monthly',
      budget_limit REAL DEFAULT 0,
      budget_monthly_usd REAL DEFAULT 0,
      current_spend_usd REAL NOT NULL DEFAULT 0,
      current_spend_tokens INTEGER NOT NULL DEFAULT 0,
      spend_reset_at INTEGER NOT NULL DEFAULT 0,
      allowed_pools TEXT,
      allowed_models TEXT,
      include_metadata INTEGER NOT NULL DEFAULT 1,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    , last_budget_warning_at INTEGER NOT NULL DEFAULT 0, last_budget_exceeded_at INTEGER NOT NULL DEFAULT 0);
INSERT INTO virtual_keys VALUES('vk-1','App backend','edc6f3bab53c243227a6485344ec90d9d9497f83710c296922deb044fffe9650','capy-fix1','pool-main',60,'usd','monthly',20.0,0.0,1.25,4000,0,NULL,NULL,1,1,1762700000000,1762700000000,0,0);
INSERT INTO virtual_keys VALUES('vk-2','Legacy script','f0b5cbfe5b46ed29c5f1bde0694059b3d7043722f2633f446a18d1614ce7019b','capy-fix2',NULL,0,'usd','monthly',0.0,10.0,0.0,0,0,'["pool-free"]','["model-a"]',0,1,1762700000000,1762700000000,0,0);
CREATE TABLE request_logs (
      id TEXT PRIMARY KEY,
      virtual_key_id TEXT REFERENCES virtual_keys(id) ON DELETE SET NULL,
      upstream_key_id TEXT REFERENCES upstream_keys(id) ON DELETE SET NULL,
      pool_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      ttft_ms INTEGER DEFAULT NULL,
      status_code INTEGER NOT NULL DEFAULT 200,
      error_message TEXT,
      streamed INTEGER NOT NULL DEFAULT 0,
      aborted INTEGER NOT NULL DEFAULT 0,
      endpoint TEXT NOT NULL,
      adaptation_meta TEXT,
      created_at INTEGER NOT NULL
    );
INSERT INTO request_logs VALUES('log-0','vk-2','up-groq','pool-main','groq','model-a',100,50,150,0.0,300,NULL,429,'rate limited',0,0,'/v1/chat/completions',NULL,1762700000000);
INSERT INTO request_logs VALUES('log-1','vk-1','up-openai','pool-main','openai','model-a',101,51,152,0.001,301,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762700060000);
INSERT INTO request_logs VALUES('log-2','vk-2','up-openai','pool-main','openai','model-a',102,52,154,0.002,302,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762700120000);
INSERT INTO request_logs VALUES('log-3','vk-1','up-groq','pool-main','groq','model-a',103,53,156,0.003,303,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762700180000);
INSERT INTO request_logs VALUES('log-4','vk-2','up-openai','pool-main','openai','model-a',104,54,158,0.004,304,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762700240000);
INSERT INTO request_logs VALUES('log-5','vk-1','up-openai','pool-main','openai','model-a',105,55,160,0.005,305,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762700300000);
INSERT INTO request_logs VALUES('log-6','vk-2','up-groq','pool-main','groq','model-a',106,56,162,0.006,306,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762700360000);
INSERT INTO request_logs VALUES('log-7','vk-1','up-openai','pool-main','openai','model-a',107,57,164,0.007,307,120,429,'rate limited',1,0,'/v1/chat/completions',NULL,1762700420000);
INSERT INTO request_logs VALUES('log-8','vk-2','up-openai','pool-main','openai','model-a',108,58,166,0.008,308,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762700480000);
INSERT INTO request_logs VALUES('log-9','vk-1','up-groq','pool-main','groq','model-a',109,59,168,0.0090000000000000011,309,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762700540000);
INSERT INTO request_logs VALUES('log-10','vk-2','up-openai','pool-main','openai','model-a',110,60,170,0.01,310,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762700600000);
INSERT INTO request_logs VALUES('log-11','vk-1','up-openai','pool-main','openai','model-a',111,61,172,0.011,311,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762700660000);
INSERT INTO request_logs VALUES('log-12','vk-2','up-groq','pool-main','groq','model-a',112,62,174,0.012,312,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762700720000);
INSERT INTO request_logs VALUES('log-13','vk-1','up-openai','pool-main','openai','model-a',113,63,176,0.013000000000000001,313,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762700780000);
INSERT INTO request_logs VALUES('log-14','vk-2','up-openai','pool-main','openai','model-a',114,64,178,0.014,314,NULL,429,'rate limited',0,0,'/v1/chat/completions',NULL,1762700840000);
INSERT INTO request_logs VALUES('log-15','vk-1','up-groq','pool-main','groq','model-a',115,65,180,0.015,315,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762700900000);
INSERT INTO request_logs VALUES('log-16','vk-2','up-openai','pool-main','openai','model-a',116,66,182,0.016,316,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762700960000);
INSERT INTO request_logs VALUES('log-17','vk-1','up-openai','pool-main','openai','model-a',117,67,184,0.017,317,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762701020000);
INSERT INTO request_logs VALUES('log-18','vk-2','up-groq','pool-main','groq','model-a',118,68,186,0.018000000000000002,318,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762701080000);
INSERT INTO request_logs VALUES('log-19','vk-1','up-openai','pool-main','openai','model-a',119,69,188,0.019,319,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762701140000);
INSERT INTO request_logs VALUES('log-20','vk-2','up-openai','pool-main','openai','model-a',120,70,190,0.02,320,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762701200000);
INSERT INTO request_logs VALUES('log-21','vk-1','up-groq','pool-main','groq','model-a',121,71,192,0.021,321,120,429,'rate limited',1,0,'/v1/chat/completions',NULL,1762701260000);
INSERT INTO request_logs VALUES('log-22','vk-2','up-openai','pool-main','openai','model-a',122,72,194,0.022,322,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762701320000);
INSERT INTO request_logs VALUES('log-23','vk-1','up-openai','pool-main','openai','model-a',123,73,196,0.023,323,120,200,NULL,1,0,'/v1/chat/completions',NULL,1762701380000);
INSERT INTO request_logs VALUES('log-24','vk-2','up-groq','pool-main','groq','model-a',124,74,198,0.024,324,NULL,200,NULL,0,0,'/v1/chat/completions',NULL,1762701440000);
CREATE TABLE model_pricing (
      id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      provider TEXT,
      upstream_key_id TEXT REFERENCES upstream_keys(id) ON DELETE CASCADE,
      capy_key_id TEXT REFERENCES virtual_keys(id) ON DELETE CASCADE,
      prompt_price_per_1m REAL NOT NULL DEFAULT 0,
      completion_price_per_1m REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
INSERT INTO model_pricing VALUES('price-1','model-a','openai','up-openai',NULL,0.5,1.5,1762700000000,1762700000000);
CREATE TABLE telegram_settings (
      id TEXT PRIMARY KEY,
      is_enabled INTEGER NOT NULL DEFAULT 0,
      bot_token_encrypted TEXT,
      chat_id TEXT,
      notify_on_budget_warning INTEGER NOT NULL DEFAULT 1,
      notify_on_budget_exceeded INTEGER NOT NULL DEFAULT 1,
      notify_on_key_cooldown INTEGER NOT NULL DEFAULT 1,
      notify_on_key_error INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
INSERT INTO telegram_settings VALUES('default',0,NULL,'12345',1,1,1,1,1762700000000,1762700000000);
CREATE TABLE system_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
INSERT INTO system_settings VALUES('daily_reset_hour','3',1762700000000);
CREATE TABLE __drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash text NOT NULL,
      created_at numeric
    );
INSERT INTO __drizzle_migrations VALUES(1,'52a0115e4bd36eae3960cd9366cc1ac1cb52d9438f69375c51f2fb1edc1eaf69',1700000000000);
PRAGMA writable_schema=ON;
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence VALUES('__drizzle_migrations',1);
CREATE INDEX idx_virtual_keys_hash ON virtual_keys(key_hash);
CREATE INDEX idx_virtual_keys_pool ON virtual_keys(pool_id);
CREATE INDEX idx_upstream_keys_pool ON upstream_keys(pool_id);
CREATE INDEX idx_pool_routes_pool ON pool_routes(pool_id);
CREATE INDEX idx_pool_routes_pool_priority ON pool_routes(pool_id, priority ASC);
CREATE INDEX idx_pool_routes_key ON pool_routes(upstream_key_id);
CREATE INDEX idx_request_logs_created_at ON request_logs(created_at);
CREATE INDEX idx_request_logs_virtual_key ON request_logs(virtual_key_id);
CREATE INDEX idx_request_logs_upstream_key ON request_logs(upstream_key_id);
CREATE INDEX idx_request_logs_pool ON request_logs(pool_id);
CREATE INDEX idx_request_logs_model ON request_logs(model);
CREATE INDEX idx_request_logs_provider ON request_logs(provider);
CREATE INDEX idx_passkey_credentials_user_id ON passkey_credentials(user_id);
CREATE INDEX idx_user_invites_token ON user_invites(token);
CREATE INDEX idx_model_pricing_model ON model_pricing(model);
CREATE INDEX idx_model_pricing_provider ON model_pricing(provider);
CREATE INDEX idx_model_pricing_upstream_key ON model_pricing(upstream_key_id);
CREATE INDEX idx_model_pricing_capy_key ON model_pricing(capy_key_id);
CREATE UNIQUE INDEX `pools_name_unique` ON `pools` (`name`);
CREATE UNIQUE INDEX `user_invites_token_unique` ON `user_invites` (`token`);
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);
CREATE UNIQUE INDEX `virtual_keys_key_hash_unique` ON `virtual_keys` (`key_hash`);
PRAGMA writable_schema=OFF;
COMMIT;
