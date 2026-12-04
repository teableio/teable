import type {
  AuthAccessMode,
  CompiledAuthGuardIR,
  CompiledAuthIdentityIR,
  CompiledDomainIR,
  DomainBindings,
  NormalizedAuthProviderKind,
} from '../core/types';

export type LoginConfigManifest = {
  readonly enabled: boolean;
  readonly userTableId: string;
  readonly emailFieldId: string;
  readonly nameFieldId?: string;
  readonly avatarFieldId?: string;
  readonly providers: ReadonlyArray<{ readonly type: NormalizedAuthProviderKind }>;
  readonly access?: {
    readonly mode: AuthAccessMode;
    readonly domains?: ReadonlyArray<string>;
  };
};

export type AuthRuleEntry = {
  readonly name: string;
  readonly mode: 'public' | 'required' | 'role';
  readonly roles: ReadonlyArray<string>;
  readonly middleware: ReadonlyArray<string>;
};

export type EmittedAuthManifest = {
  readonly enabled: boolean;
  readonly loginConfig: LoginConfigManifest | null;
  readonly profileTableId: string | null;
  readonly attributionTableIds: ReadonlyArray<string>;
  readonly attributionByEntity: Readonly<Record<string, string>>;
  readonly queries: Readonly<Record<string, AuthRuleEntry>>;
  readonly commands: Readonly<Record<string, AuthRuleEntry>>;
  readonly pages: Readonly<Record<string, AuthRuleEntry>>;
  readonly publicRoutes: ReadonlyArray<string>;
  readonly protectedRoutes: ReadonlyArray<string>;
};

function buildLoginConfig(
  auth: CompiledAuthIdentityIR | undefined,
  bindings: DomainBindings
): { readonly loginConfig: LoginConfigManifest | null; readonly profileTableId: string | null } {
  if (!auth) return { loginConfig: null, profileTableId: null };
  const profileBinding = auth.profileEntity ? bindings.entities[auth.profileEntity] : undefined;
  const userTableId = profileBinding?.tableId ?? '';
  const emailFieldName = auth.emailField ?? 'email';
  const emailFieldId =
    profileBinding?.fields[emailFieldName] ?? profileBinding?.primaryFieldId ?? '';
  const nameFieldId = auth.nameField ? profileBinding?.fields[auth.nameField] : undefined;
  const avatarFieldId = auth.avatarField ? profileBinding?.fields[auth.avatarField] : undefined;
  const enabled = auth.providers.length > 0 && Boolean(userTableId && emailFieldId);
  return {
    profileTableId: profileBinding?.tableId ?? null,
    loginConfig: {
      enabled,
      userTableId,
      emailFieldId,
      ...(nameFieldId ? { nameFieldId } : {}),
      ...(avatarFieldId ? { avatarFieldId } : {}),
      providers: auth.providers.map((type) => ({ type })),
      ...(auth.access ? { access: auth.access } : {}),
    },
  };
}

function resolveAuthRuleEntry(params: {
  readonly name: string;
  readonly auth?: CompiledAuthGuardIR;
  readonly middleware: ReadonlyArray<string>;
  readonly middlewareRoles?: ReadonlyArray<string>;
  readonly hasMiddlewarePolicies?: boolean;
  readonly hasModelAuth: boolean;
}): AuthRuleEntry {
  const { name, auth, middleware, middlewareRoles, hasMiddlewarePolicies, hasModelAuth } = params;
  if (auth) {
    return {
      name,
      mode: auth.mode,
      roles: [...(auth.roles ?? [])],
      middleware: [...middleware],
    };
  }
  if ((middlewareRoles?.length ?? 0) > 0 || middleware.length > 0 || hasMiddlewarePolicies) {
    return {
      name,
      mode: (middlewareRoles?.length ?? 0) > 0 ? 'role' : 'required',
      roles: [...(middlewareRoles ?? [])],
      middleware: [...middleware],
    };
  }
  return {
    name,
    mode: hasModelAuth ? 'required' : 'public',
    roles: [],
    middleware: [],
  };
}

export function emitAuthManifest(
  ir: CompiledDomainIR,
  bindings: DomainBindings
): EmittedAuthManifest {
  const { loginConfig, profileTableId } = buildLoginConfig(ir.auth, bindings);
  const attributionByEntity: Record<string, string> = {};
  const attributionTableIds: string[] = [];

  for (const entityName of ir.auth?.attributionEntities ?? []) {
    const tableId = bindings.entities[entityName]?.tableId;
    if (tableId) {
      attributionByEntity[entityName] = tableId;
      attributionTableIds.push(tableId);
    }
  }

  const hasModelAuth = Boolean(ir.auth);
  const queries = Object.fromEntries(
    ir.queries.map((q) => [
      q.name,
      resolveAuthRuleEntry({
        name: q.name,
        auth: q.auth,
        middleware: q.middleware,
        middlewareRoles: q.middlewareRoles,
        hasMiddlewarePolicies: Boolean(q.middlewarePolicies?.length),
        hasModelAuth,
      }),
    ])
  );
  const commands = Object.fromEntries(
    ir.commands.map((c) => [
      c.name,
      resolveAuthRuleEntry({
        name: c.name,
        auth: c.auth,
        middleware: c.middleware,
        middlewareRoles: c.middlewareRoles,
        hasMiddlewarePolicies: Boolean(c.middlewarePolicies?.length),
        hasModelAuth,
      }),
    ])
  );
  // Pages default to 'public' unless explicitly protected with page.auth or middleware (partial-auth model).
  const pageEntries = ir.pages.map((p) => {
    const entry = resolveAuthRuleEntry({
      name: p.name,
      auth: p.auth,
      middleware: p.middleware,
      middlewareRoles: p.middlewareRoles,
      hasMiddlewarePolicies: Boolean(p.middlewarePolicies?.length),
      hasModelAuth: false,
    });
    return { route: p.route, entry };
  });
  const pages = Object.fromEntries(pageEntries.map(({ entry }) => [entry.name, entry]));
  const publicRoutes = pageEntries
    .filter(({ entry }) => entry.mode === 'public')
    .map(({ route }) => route);
  const protectedRoutes = pageEntries
    .filter(({ entry }) => entry.mode !== 'public')
    .map(({ route }) => route);

  return {
    enabled: Boolean(loginConfig?.enabled),
    loginConfig,
    profileTableId,
    attributionTableIds,
    attributionByEntity,
    queries,
    commands,
    pages,
    publicRoutes,
    protectedRoutes,
  };
}
