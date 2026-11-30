import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Booking integration tests against a real PostgreSQL database (`npm run test:int`).
 * TEST_DATABASE_URL must point at a throwaway database whose name contains "test": the suite
 * truncates its tables. Apply the schema first: DATABASE_URL=$TEST_DATABASE_URL npm run db:push
 */
export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["src/**/*.int.test.ts"],
    env: {
      DATABASE_URL:
        process.env.TEST_DATABASE_URL ??
        "postgresql://postgres:postgres@localhost:5432/dent_assis_test",
      RESEND_API_KEY: "",
    },
    // one database: files run one after another
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    restoreMocks: true,
  },
});
