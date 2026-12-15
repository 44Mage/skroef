require("dotenv").config();
const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || "postgresql://localhost:5432/skroef"
});

async function testDbConnection() {
  const client = await pool.connect();
  try {
    const result = await client.query("SELECT NOW() AS server_time, current_database() AS db_name");
    return result.rows[0];
  } finally {
    client.release();
  }
}

module.exports = {
  pool,
  testDbConnection
};
