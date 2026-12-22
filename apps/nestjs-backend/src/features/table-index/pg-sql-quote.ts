/** Quote a PostgreSQL identifier, doubling any `"` inside it. */
export const quotePgIdent = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;

/** Quote a PostgreSQL string literal, doubling any `'` inside it. */
export const quotePgLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/**
 * Dollar-quote the body of a DO block with a tag the body does not contain, so
 * no value written into the body can close the block early.
 */
export const dollarQuotePgBody = (body: string): string => {
  let tag = '$do$';
  for (let attempt = 0; body.includes(tag); attempt++) {
    tag = `$do${attempt}$`;
  }
  return `${tag}${body}${tag}`;
};
