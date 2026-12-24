-- Model called on the provider by a pool route. model_pattern stays the public name
-- requested by the client; NULL keeps the previous behaviour (call the requested model).
ALTER TABLE pool_routes ADD COLUMN target_model TEXT;
