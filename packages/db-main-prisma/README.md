# @teable/db-main-prisma

<p align="left">
  <a aria-label="Build" href="https://github.com/teableio/teable/actions?query=workflow%3ACI">
    <img alt="build" src="https://img.shields.io/github/workflow/status/teableio/teable/CI-web-app/main?label=CI&logo=github&style=flat-quare&labelColor=000000" />
  </a>
</p>

## Intro

Basic demo of a shared package using [prisma](<(https://prisma.io)>) to handle database access, part of the [nextjs-monorepo-example](https://github.com/teableio/teable)

## Transaction completion

The PostgreSQL adapter is shared by metadata and data Prisma clients. Prisma 6.2.1
could mistake an unmapped PostgreSQL error from `COMMIT` for success; Prisma 7.10.1
rejects with a `DriverAdapterError` whose message is only the error kind and which
has no SQLSTATE. The checked-out connection proxy keeps these errors on Prisma's
JavaScript-error path, retaining the driver error as `cause` and its SQLSTATE as
top-level `code`, without top-level `severity`.
Enclosing operations can retry `40P01` / `40001` conflicts or `23505` unique
violations under their existing policies. The proxy does not retry `COMMIT`,
change ordinary query error mapping, or alter connection release. `$tx` rejects
before after-transaction callbacks run.

The real PostgreSQL regression in the backend's `prisma-transaction.pg.spec.ts`
uses a deferred constraint trigger to check rejection, rollback, callback
suppression, and subsequent reuse of the one-connection pool.
The record API regression in `record.e2e-spec.ts` also injects fail-once deferred
`40P01` and `40001` errors: the real v1 PATCH must retry the operation and return
the persisted value, rather than report a successful rolled-back update.

## Quick start

Start the database with `docker-compose up database` then run

```bash
cd packages/db-main-prisma
yarn prisma-db-push
```

> See the .env(.local|.production|.development) file to edit the connection.
> **Curious about the setup ?**, we use [dotenv-flow](https://github.com/kerimdzhanov/dotenv-flow) under the hood read [this](https://github.com/prisma/prisma/issues/3865)
> and see the script section of [./package.json](./package.json)

## Install

### Database

#### Option 1: Postgresql local

The default env for `PRISMA_DATABASE_URL` is defined in the main [.env](.env) file.
By default, it connects to the postgresql service defined in [../../docker-compose.yml](../../dockers/docker-compose.yml).

Ensure you have docker and docker-compose and run

```bash
# In the root folder
docker-compose up database
# Alternatively, from any folder
yarn docker:up
```

#### Option 2: An hosted postgres instance

To quick start, you can use a free tier at supabase.io, but all providers will work.

As an example, simply create an `.env.local` and set the supabase pgbouncer url:

```env
PRISMA_DATABASE_URL=postgresql://postgres:[PASSWORD]@[HOST]:[PORT]/postgres?schema=public&pgbouncer=true&sslmode=require&sslaccept=strict&sslcert=../config/certs/supabase-prod-ca-2021.crt
```

> You can append `&connection_limit=1` if deploying on a serverless/lambda provider (ie: vercel, netlify...)

## DB creation

To create the database, simply run

```bash
yarn prisma-db-push
```

## DB type generation

Create or update the types. This is generally automatically done in
a postinstall from any app, see script section of [../../apps/nextjs-app/package.json](../../apps/nextjs-app/package.json)
or try it out with `yarn workspace web-app postinstall`

```bash
yarn prisma generate
```
