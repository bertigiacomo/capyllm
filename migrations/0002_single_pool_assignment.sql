-- From this version a CapyKey reaches the providers only through virtual_keys.pool_id,
-- and only the current budget columns are read. This migration makes explicit what the
-- gateway used to resolve implicitly at request time, so no working key changes behaviour.

-- 1. Upstream keys assigned through the legacy upstream_keys.pool_id to a pool id that has
--    no row in pools used to serve that id anyway: create the pool so they keep working.
INSERT INTO pools (id, name, description, created_at, updated_at)
SELECT DISTINCT k.pool_id,
       CASE WHEN EXISTS (SELECT 1 FROM pools p2 WHERE p2.name = k.pool_id) THEN k.pool_id || ' (imported)' ELSE k.pool_id END,
       'Created by the 0002 migration from the legacy upstream key assignment',
       CAST(strftime('%s', 'now') AS INTEGER) * 1000,
       CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM upstream_keys k
WHERE k.pool_id IS NOT NULL AND k.pool_id != ''
  AND NOT EXISTS (SELECT 1 FROM pools p WHERE p.id = k.pool_id);

-- 2. Every upstream key still assigned through upstream_keys.pool_id gets its pool route
--    (v1.0.0 did the same at every startup).
INSERT INTO pool_routes (id, pool_id, upstream_key_id, priority, model_pattern, created_at)
SELECT 'route-' || lower(hex(randomblob(16))), k.pool_id, k.id, 0, '*', CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM upstream_keys k
JOIN pools p ON p.id = k.pool_id
WHERE NOT EXISTS (SELECT 1 FROM pool_routes r WHERE r.pool_id = k.pool_id AND r.upstream_key_id = k.id);

-- 3. CapyKeys configured with the legacy allowed_pools list: the first listed pool that
--    exists, which is where the gateway sent them first. Malformed lists are left alone
--    (they were already refused with an error); lists starting with '*' go to step 4.
UPDATE virtual_keys
SET pool_id = (
  SELECT j.value
  FROM json_each(
    CASE WHEN json_valid(virtual_keys.allowed_pools)
         THEN CASE WHEN json_type(virtual_keys.allowed_pools) = 'array' THEN virtual_keys.allowed_pools ELSE '[]' END
         ELSE '[]' END
  ) AS j
  JOIN pools p ON p.id = j.value
  ORDER BY j.key
  LIMIT 1
)
WHERE pool_id IS NULL AND allowed_pools IS NOT NULL AND allowed_pools != ''
  AND COALESCE(CASE WHEN json_valid(allowed_pools)
                    THEN CASE WHEN json_type(allowed_pools) = 'array' THEN json_extract(allowed_pools, '$[0]') = '*' ELSE 0 END
                    ELSE 0 END, 0) = 0;

-- 4. CapyKeys with no pool (no list, an empty list or ['*']) were served by the oldest pool.
UPDATE virtual_keys
SET pool_id = (SELECT id FROM pools ORDER BY created_at ASC, id ASC LIMIT 1)
WHERE pool_id IS NULL
  AND (CASE
         WHEN allowed_pools IS NULL OR allowed_pools = '' THEN 1
         WHEN json_valid(allowed_pools) THEN
           CASE WHEN json_type(allowed_pools) = 'array'
                THEN (json_array_length(allowed_pools) = 0 OR json_extract(allowed_pools, '$[0]') = '*')
                ELSE 0 END
         ELSE 0
       END) = 1;

-- 5. Budgets still stored only in the legacy columns move to the current ones.
UPDATE upstream_keys
SET budget_limit = daily_token_limit
WHERE (budget_limit IS NULL OR budget_limit = 0) AND daily_token_limit > 0;

UPDATE upstream_keys
SET current_spend_tokens = current_daily_tokens
WHERE current_spend_tokens = 0 AND current_daily_tokens > 0;

UPDATE upstream_keys
SET spend_reset_at = daily_tokens_reset_at
WHERE spend_reset_at = 0 AND daily_tokens_reset_at > 0;

UPDATE virtual_keys
SET budget_limit = budget_monthly_usd
WHERE (budget_limit IS NULL OR budget_limit = 0) AND budget_monthly_usd > 0;

UPDATE pools SET budget_limit = 0 WHERE budget_limit IS NULL;
UPDATE upstream_keys SET budget_limit = 0 WHERE budget_limit IS NULL;
UPDATE virtual_keys SET budget_limit = 0 WHERE budget_limit IS NULL;
