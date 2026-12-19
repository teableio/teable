import type { ParsedUrlQuery } from 'node:querystring';

// Closing the confirmation removes newProject and leaves view=projects. Reloading
// that list must also be read-only. Reject ambiguous creation intents by default.
export const isProjectListIntent = (query: ParsedUrlQuery) =>
  query.view === 'projects' || query.newProject !== undefined;
