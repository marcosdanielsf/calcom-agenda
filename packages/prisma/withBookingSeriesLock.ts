import process from "node:process";
import { Client } from "pg";

// A separate connection keeps the guard for the writer's entire lifetime.
// Never return this session to a pool with a lock still held.
export async function withBookingSeriesLock<T>(id: string, run: (acquired: boolean) => Promise<T>) {
  const connectionString = process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Missing booking database");
  const client = new Client({ connectionString, connectionTimeoutMillis: 5000 });
  let lost = false;
  client.on("error", () => {
    lost = true;
  });
  try {
    await client.connect();
    await client.query("BEGIN");
    const result = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
      ["nexus-series:" + id]
    );
    const value = await run(result.rows[0]?.acquired === true);
    if (lost) throw new Error("Booking series guard disconnected");
    return value;
  } finally {
    await client.end();
  }
}
