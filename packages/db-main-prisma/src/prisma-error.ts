/**
 * What the database said about a failed Prisma query. Prisma 7 keeps it in
 * `meta.driverAdapterError.cause`; Prisma 6 copied the SQLSTATE and message of a failed raw query
 * to `meta.code` / `meta.message` and the fields of a violated unique constraint to
 * `meta.target`. Read it through these helpers rather than from `meta`; they still read the
 * Prisma 6 fields, which errors built by hand in tests carry.
 */
interface IDriverAdapterErrorCause {
  originalCode?: unknown;
  originalMessage?: unknown;
  constraint?: { fields?: unknown; index?: unknown };
}

interface IPrismaErrorMeta {
  code?: unknown;
  message?: unknown;
  target?: unknown;
  driverAdapterError?: { cause?: IDriverAdapterErrorCause };
}

const getMeta = (error: unknown): IPrismaErrorMeta | undefined => {
  if (!error || typeof error !== 'object' || !('meta' in error)) return undefined;
  const { meta } = error as { meta?: unknown };
  return meta && typeof meta === 'object' ? (meta as IPrismaErrorMeta) : undefined;
};

const getCause = (meta: IPrismaErrorMeta | undefined): IDriverAdapterErrorCause | undefined => {
  const cause = meta?.driverAdapterError?.cause;
  return cause && typeof cause === 'object' ? cause : undefined;
};

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** The SQLSTATE of the statement that failed (`40P01`, `23505`, ...), not Prisma's `P2010`. */
export const getPrismaDbErrorCode = (error: unknown): string | undefined => {
  const meta = getMeta(error);
  return asString(getCause(meta)?.originalCode) ?? asString(meta?.code);
};

/** PostgreSQL's own message for the statement that failed. */
export const getPrismaDbErrorMessage = (error: unknown): string | undefined => {
  const meta = getMeta(error);
  return asString(getCause(meta)?.originalMessage) ?? asString(meta?.message);
};

/**
 * The unique constraint a write violated (P2002): its fields when the driver reports them, and
 * otherwise its index name, which is what PostgreSQL reports (`short_link_code_key`). Prisma 6
 * mapped an index it knew to its fields.
 */
export const getPrismaUniqueConstraintTarget = (error: unknown): string[] | undefined => {
  const meta = getMeta(error);
  const constraint = getCause(meta)?.constraint;
  if (Array.isArray(constraint?.fields)) {
    return constraint.fields.filter((field): field is string => typeof field === 'string');
  }
  const index = asString(constraint?.index);
  if (index) return [index];
  if (Array.isArray(meta?.target)) {
    return meta.target.filter((field): field is string => typeof field === 'string');
  }
  const target = asString(meta?.target);
  return target ? [target] : undefined;
};
