import { defineConfig } from 'prisma/config';

// Prisma 7 takes the database url and the seed command from here, no longer from the schema and
// package.json. `generate` needs no url, so it may be unset; `run-prisma-command.mjs` sets it for
// the commands that connect.
export default defineConfig({
  datasource: { url: process.env.PRISMA_DATABASE_URL },
  migrations: { seed: 'tsx ./prisma/seed.ts' },
});
