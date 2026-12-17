export const resolvePositiveInteger = (value: unknown): number | undefined => {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value.trim())
        : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};

export const resolveBoolean = (value: unknown, defaultValue = false): boolean => {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
};

/**
 * Whether the v2 data-query routes are registered. Every module and test that depends on those
 * routes reads this, so the registration condition and the route ledgers cannot drift apart.
 */
export const isV2DataQueryEnabled = (env: Record<string, unknown>): boolean =>
  resolveBoolean(env.V2_DATA_QUERY_ENABLED, false) ||
  resolveBoolean(env.V2_DATA_QUERY_EXECUTE_ENABLED, false);
