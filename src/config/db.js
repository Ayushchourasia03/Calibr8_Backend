import dotenv from "dotenv";
dotenv.config();
import { PrismaClient } from "@prisma/client";
import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaPg } from "@prisma/adapter-pg";
import { neonConfig } from "@neondatabase/serverless";
import ws from "ws";
import { readLimit } from "./limits.js";

neonConfig.webSocketConstructor = ws;

const connectionString = process.env.DATABASE_URL;

let prisma;

if (connectionString) {
  // AUDIT-011: without a connection timeout a request waits for a connection
  // for as long as the database (or the network) does not answer. The
  // per-query limit is a role setting on the server (statement_timeout, see
  // prisma/sql/2027-01-02_runtime_role_timeouts.sql): Neon's pooler ignores
  // timeouts sent by the client.
  const pool = {
    connectionString,
    max: readLimit("DB_POOL_MAX"),
    connectionTimeoutMillis: readLimit("DB_CONNECT_TIMEOUT_MS"),
    idleTimeoutMillis: readLimit("DB_IDLE_TIMEOUT_MS"),
  };
  const adapter = connectionString.includes("neon.tech")
    ? new PrismaNeon(pool)
    : new PrismaPg(pool);
  prisma = new PrismaClient({ adapter });
} else {
  prisma = new PrismaClient();
}

export default prisma;
