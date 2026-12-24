// Test preload: no test may ever open the real database in ./data.
// Tests that need a file-backed database pass an explicit path to initDatabase().
process.env.CAPY_DB_PATH = ':memory:';
delete process.env.DATABASE_URL;
