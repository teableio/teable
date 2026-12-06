import type {
  Action,
  RoutineAction,
  AppAction,
  AutomationAction,
  BaseAction,
  FieldAction,
  RecordAction,
  TableAction,
  UserAction,
  ViewAction,
} from './actions';

export const OAUTH_ACTIONS: (
  | RoutineAction
  | AppAction
  | BaseAction
  | TableAction
  | ViewAction
  | FieldAction
  | RecordAction
  | UserAction
  | AutomationAction
)[] = [
  'app|create',
  'app|delete',
  'app|read',
  'app|update',
  'base|create',
  'base|delete',
  'base|read',
  'base|read_all',
  'base|update',
  'base|table_import',
  'base|table_export',
  'base|query_data',
  'base|save_query',
  'base|authority_matrix_config',
  'table|create',
  'table|delete',
  'table|export',
  'table|import',
  'table|read',
  'table|update',
  'table|trash_read',
  'table|trash_update',
  'table|trash_reset',
  'table|archive_read',
  'table|archive_manage',
  'view|create',
  'view|delete',
  'view|read',
  'view|update',
  'field|create',
  'field|delete',
  'field|read',
  'field|update',
  'record|comment',
  'record|create',
  'record|delete',
  'record|read',
  'record|update',
  'record|archive',
  'automation|create',
  'automation|delete',
  'automation|read',
  'automation|update',
  'routine|create',
  'routine|delete',
  'routine|read',
  'routine|update',
  'user|email_read',
  'user|integrations',
  'user|spaces_read',
  'user|self_hosted_licenses_read',
  'user|notifications_send',
];

// For apps that show what a user pays for or send them notifications (the community forum's
// plan badges and replies). The CLI does neither, and asking would put them on its consent
// screen.
const NOT_FOR_CLI_ACTIONS: readonly UserAction[] = [
  'user|spaces_read',
  'user|self_hosted_licenses_read',
  'user|notifications_send',
];

const sharedCliOAuthScopes = OAUTH_ACTIONS.filter(
  (action) => !NOT_FOR_CLI_ACTIONS.includes(action as UserAction)
);

/**
 * First-party OAuth application for the Teable AI Tools CLI (`@teable/cli`).
 *
 * Every Teable deployment seeds this app on startup (see the backend's
 * OAuthAppInitService) so the CLI's Authorization Code + PKCE login works out of
 * the box — self-hosted and private environments need no manual OAuth app setup.
 *
 * This descriptor is the single source of truth: the CLI reads `clientId` from it,
 * and the backend reconciles the `oauth_app` row against the whole object.
 */
export const cliOAuthApp = {
  clientId: 'clttckxmg4deadomjhs',
  name: 'Teable CLI',
  homepage: 'https://www.npmjs.com/package/@teable/cli',
  description:
    'Official Teable AI Tools CLI — operate projects, tables, fields, views and records from your terminal.',
  /** Storage path of the logo asset shown on the OAuth consent screen. */
  logo: 'logo/email-logo',
  /**
   * Loopback redirect URI. The CLI binds a random localhost port for each login;
   * OAuth PKCE loopback matching ignores the port, so one portless entry is enough.
   */
  redirectUris: ['http://127.0.0.1/callback'],
  scopes: [...sharedCliOAuthScopes, 'table_record_history|read'] satisfies Action[],
  /**
   * The device grant is per-app opt-in (its approval page is a phishing
   * surface); the CLI is why the flow exists, so it opts in.
   */
  allowDeviceFlow: true,
};

/**
 * First-party OAuth application for the teable-next CLI (`@teable/next-cli`), which starts,
 * checks out, previews and publishes Teable apps (projects that run in teable-next) from a
 * terminal or a person's agent. Seeded like the Teable CLI's.
 *
 * It signs in with the device flow only: `teable-next login` prints a link and a code, and the
 * person allows it in the browser where they are signed in. It asks for what its commands use:
 * the projects (an app's code and versions are its project's), their data (an app's methods,
 * through teable-next), and who the person is.
 */
export const teableNextCliOAuthApp = {
  clientId: 'cltl3cl6ucr2i8o0qu3',
  name: 'teable-next CLI',
  homepage: 'https://www.npmjs.com/package/@teable/next-cli',
  description:
    'Official CLI for Teable apps — start, check out, preview and publish them from your terminal or your agent.',
  logo: 'logo/email-logo',
  redirectUris: [] as string[],
  scopes: [
    'base|read',
    'base|update',
    'record|read',
    'record|update',
    'user|email_read',
  ] satisfies Action[],
  allowDeviceFlow: true,
  /**
   * The approval page takes this app's code from the link the CLI prints and asks for one
   * click, saying in plain words what the app can do (`oauth:deviceSummary.teableNextCli`)
   * instead of listing scopes. Only a first-party app whose few scopes fit in a sentence has
   * one: anyone can start a flow under a client id, and a link that carries the code is the
   * shape device-code phishing takes, so the page must make the stakes plain.
   */
  deviceSummary: 'teableNextCli' as const,
};

/** The OAuth apps every deployment seeds on startup (the backend's OAuthAppInitService). */
export const firstPartyOAuthApps = [cliOAuthApp, teableNextCliOAuthApp];

/** A plain account of what a first-party app may do, by its key under `oauth:deviceSummary`. */
export type IDeviceSummary = typeof teableNextCliOAuthApp.deviceSummary;

/**
 * The plain account the device approval page shows for `clientId`, which also lets the page
 * take the code from a link (`verification_uri_complete`); undefined for every other app.
 */
export const deviceSummaryOf = (clientId: string): IDeviceSummary | undefined =>
  clientId === teableNextCliOAuthApp.clientId ? teableNextCliOAuthApp.deviceSummary : undefined;

// Account-level scopes a self-registered (anonymous) client must never hold:
// stored third-party credentials and the user's email are not Teable data.
const NOT_FOR_MCP_ACTIONS: readonly UserAction[] = ['user|integrations', 'user|email_read'];

/**
 * The shared OAuth scope set without MCP's excluded account-level scopes. Published
 * as `scopes_supported` in the MCP resource metadata, and used as both the default
 * and ceiling for dynamically registered clients. The token still acts with the
 * user's own permissions.
 */
export const mcpOAuthScopes = sharedCliOAuthScopes.filter(
  (action) => !NOT_FOR_MCP_ACTIONS.includes(action as UserAction)
);
