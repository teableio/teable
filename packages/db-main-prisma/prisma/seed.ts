/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ParseArgsConfig } from 'node:util';
import { parseArgs } from 'node:util';
import type { parseDsnOrThrow } from '@httpx/dsn-parser';
import { parseDsn as parse } from '@httpx/dsn-parser';
import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapterFromUrl } from '../src/prisma-pg-adapter';
import { SpaceSeeds } from '../src/seeds/e2e/space-seeds';
import { UserSeeds } from '../src/seeds/e2e/user-seeds';
import { installUndoCaptureGlobals } from './installUndoCaptureGlobals';

export type IDsn = ReturnType<typeof parseDsnOrThrow>;

export function parseDsn(dsn: string): IDsn {
  const parsedDsn = parse(dsn);

  if (!parsedDsn.success) {
    throw new Error(`DATABASE_URL ${parsedDsn.reason}`);
  }
  if (!parsedDsn.value.port) {
    throw new Error(`DATABASE_URL must provide a port`);
  }
  if (parsedDsn.value.driver !== 'postgresql') {
    throw new Error(`DATABASE_URL driver ${parsedDsn.value.driver} is not supported`);
  }

  return parsedDsn.value;
}

let prisma: PrismaClient | undefined;

const options: ParseArgsConfig['options'] = {
  e2e: { type: 'boolean', default: false },
  log: { type: 'boolean', default: false },
};

async function main() {
  const {
    values: { e2e, log },
  } = parseArgs({ options });
  const databaseUrl = process.env.PRISMA_DATABASE_URL!;
  const { driver } = parseDsn(databaseUrl);

  console.log('🌱         Seed E2E: ', e2e);
  console.log('🌱      Environment: ', process.env.NODE_ENV);
  console.log('🌱     Database Url: ', databaseUrl);
  console.log('🌱  Database Driver: ', driver);

  prisma = new PrismaClient({ adapter: createPrismaPgAdapterFromUrl(databaseUrl) });

  if (e2e) {
    await installUndoCaptureGlobals(prisma, driver);

    const userSeeds = new UserSeeds(prisma, driver as any, Boolean(log));
    await userSeeds.execute();

    const spaceSeeds = new SpaceSeeds(prisma, driver as any, Boolean(log));
    await spaceSeeds.execute();
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma?.$disconnect();
  });
