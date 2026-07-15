import { defineConfig } from "drizzle-kit";

const databaseUrl = process.env["DATABASE_URL"];

export default defineConfig({
  dialect: "postgresql",
  out: "./drizzle",
  schema: "./src/infrastructure/database/schema.ts",
  strict: true,
  verbose: true,
  ...(databaseUrl === undefined ? {} : { dbCredentials: { url: databaseUrl } }),
});
