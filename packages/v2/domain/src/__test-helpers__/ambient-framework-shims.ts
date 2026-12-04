/**
 * Shared ambient `.d.ts` declaration strings used by virtual TypeScript compiler hosts
 * across `@teable/v2-domain` adapter and runtime-template specs.
 *
 * All declarations live inside string literals so `oxlint` (`domain-strict/*`) passes.
 */

export const AMBIENT_CSS_DTS = `
declare module '*.css' {}
`;

export const AMBIENT_NEXTJS_DTS = `
declare module 'next/cache' {
  export function revalidatePath(path: string, type?: string): void;
  export function revalidateTag(tag: string, profile?: string): void;
  export function unstable_cache<T extends (...args: never[]) => unknown>(
    cb: T,
    keyParts?: ReadonlyArray<string>,
    options?: {
      readonly revalidate?: number | false;
      readonly tags?: ReadonlyArray<string>;
    }
  ): T;
}
declare module 'next/navigation' {
  export function redirect(url: string): never;
  export function usePathname(): string;
  export function useRouter(): {
    push(href: string): void;
    replace(href: string): void;
    refresh(): void;
    back(): void;
  };
}
declare module 'next/headers' {
  export function cookies(): Promise<{
    get(name: string): { readonly name: string; readonly value: string } | undefined;
  }>;
  export function headers(): Promise<{
    get(name: string): string | null;
  }>;
}
declare module 'next/link' {
  export default function Link(props: {
    readonly href: string;
    readonly className?: string;
    readonly children?: unknown;
  }): unknown;
}
declare module 'next/server' {
  export class NextRequest extends Request {
    readonly nextUrl: URL;
  }
  export class NextResponse extends Response {
    static json(body: unknown, init?: ResponseInit): NextResponse;
  }
}
`;

export const AMBIENT_REACT_DTS = `
declare module 'react' {
  export type ReactNode = unknown;
  export interface Context<T> {
    readonly Provider: (props: { readonly value: T; readonly children?: ReactNode }) => ReactNode;
  }
  export function createContext<T>(defaultValue: T): Context<T>;
  export function useContext<T>(context: Context<T>): T;
  export function useMemo<T>(factory: () => T, deps: ReadonlyArray<unknown>): T;
  export function useDeferredValue<T>(value: T): T;
  export function createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: ReadonlyArray<unknown>
  ): unknown;
  export function useEffect(effect: () => void | (() => void), deps?: ReadonlyArray<unknown>): void;
  export function useState<S>(
    initialState: S | (() => S)
  ): [S, (value: S | ((prev: S) => S)) => void];
  export function useTransition(): [boolean, (callback: () => void) => void];
  export function useRef<T>(initialValue: T): { current: T };
  export function useCallback<T extends (...args: never[]) => unknown>(
    callback: T,
    deps: ReadonlyArray<unknown>
  ): T;
  export function cache<T extends (...args: never[]) => unknown>(fn: T): T;
  export type FormEvent<T = unknown> = { preventDefault(): void; currentTarget: T };
  export type ChangeEvent<T = unknown> = { target: T & { value: string; checked?: boolean } };
  export interface ComponentProps<T = unknown> {
    [k: string]: unknown;
  }
}
declare module 'react/jsx-runtime' {
  interface CommonProps {
    readonly key?: string | number;
    readonly children?: unknown;
    readonly className?: string;
    readonly role?: string;
    readonly id?: string;
    readonly title?: string;
    readonly 'aria-label'?: string;
    readonly 'aria-modal'?: boolean | 'true' | 'false';
    readonly [dataAttr: \`data-\${string}\`]: unknown;
  }
  interface ClickProps extends CommonProps {
    readonly onClick?: (e: { preventDefault(): void; stopPropagation(): void }) => void;
  }
  interface InputProps extends CommonProps {
    readonly type?: string;
    readonly value?: string | number;
    readonly checked?: boolean;
    readonly placeholder?: string;
    readonly required?: boolean;
    readonly disabled?: boolean;
    readonly step?: string | number;
    readonly onChange?: (e: {
      target: { value: string; checked: boolean };
      preventDefault(): void;
    }) => void;
  }
  interface SelectProps extends CommonProps {
    readonly value?: string;
    readonly required?: boolean;
    readonly disabled?: boolean;
    readonly onChange?: (e: { target: { value: string }; preventDefault(): void }) => void;
    readonly onClick?: (e: { stopPropagation(): void }) => void;
  }
  interface TextareaProps extends CommonProps {
    readonly rows?: number;
    readonly value?: string;
    readonly required?: boolean;
    readonly disabled?: boolean;
    readonly placeholder?: string;
    readonly onChange?: (e: { target: { value: string }; preventDefault(): void }) => void;
  }
  export namespace JSX {
    interface IntrinsicAttributes {
      readonly key?: string | number | null;
    }
    interface IntrinsicElements {
      div: ClickProps;
      span: CommonProps;
      p: CommonProps;
      strong: CommonProps;
      h1: CommonProps;
      h2: CommonProps;
      h3: CommonProps;
      header: CommonProps;
      main: CommonProps;
      section: CommonProps;
      nav: CommonProps;
      a: ClickProps & { readonly href?: string };
      pre: CommonProps;
      button: ClickProps & {
        readonly type?: 'button' | 'submit' | 'reset';
        readonly disabled?: boolean;
      };
      input: InputProps;
      select: SelectProps;
      option: CommonProps & { readonly value?: string | number };
      textarea: TextareaProps;
      label: CommonProps & { readonly htmlFor?: string };
      form: CommonProps & {
        readonly onSubmit?: (e: { preventDefault(): void; stopPropagation(): void }) => void;
      };
      table: CommonProps;
      thead: CommonProps;
      tbody: CommonProps;
      tr: ClickProps;
      th: CommonProps;
      td: ClickProps & { readonly colSpan?: number };
    }
  }
  export function jsx(type: unknown, props: unknown, key?: string): unknown;
  export function jsxs(type: unknown, props: unknown, key?: string): unknown;
  export const Fragment: unknown;
}
`;

export const AMBIENT_TANSTACK_QUERY_DTS = `
declare module '@tanstack/react-query' {
  export class QueryClient {
    constructor(config?: Record<string, unknown>);
    clear(): void;
    invalidateQueries(filters: { queryKey: ReadonlyArray<unknown> }): Promise<void>;
    ensureQueryData<T>(opts: T): Promise<unknown>;
    getQueryData<T = unknown>(queryKey: ReadonlyArray<unknown>): T | undefined;
    setQueryData<T = unknown>(
      queryKey: ReadonlyArray<unknown>,
      updater: T | ((prev: T | undefined) => T)
    ): T;
  }
  export function QueryClientProvider(props: {
    readonly client: QueryClient;
    readonly children?: unknown;
  }): unknown;
  export function useQueryClient(): QueryClient;
  export function queryOptions<T>(opts: T): T;
  export function useQuery<TQueryFnData = unknown, TData = TQueryFnData>(opts: {
    readonly queryKey: ReadonlyArray<unknown>;
    readonly queryFn: (ctx: { readonly signal?: AbortSignal }) => Promise<TQueryFnData>;
    readonly initialData?: TData;
    readonly initialDataUpdatedAt?: number;
    readonly enabled?: boolean;
  }): {
    readonly data: TData | undefined;
    readonly isFetching: boolean;
    readonly refetch: () => Promise<unknown>;
  };
  export function useMutation<
    TData = unknown,
    TError = Error,
    TVariables = void,
    TContext = unknown,
  >(opts: {
    readonly onMutate?: (variables: TVariables) => TContext | Promise<TContext> | undefined;
    readonly mutationFn: (variables: TVariables) => Promise<TData>;
    readonly onError?: (
      error: TError,
      variables: TVariables,
      context: TContext | undefined
    ) => void;
    readonly onSuccess?: (
      data: TData,
      variables: TVariables,
      context: TContext | undefined
    ) => void;
  }): {
    readonly mutate: (variables: TVariables) => void;
    readonly mutateAsync: (variables: TVariables) => Promise<TData>;
    readonly isPending: boolean;
    readonly reset: () => void;
  };
}
`;

export const AMBIENT_TANSTACK_ROUTER_DTS = `
declare module '@tanstack/react-start' {
  export function createServerFn<M extends string>(_opts?: { method?: M }): {
    handler<TOut>(fn: () => Promise<TOut> | TOut): () => Promise<TOut>;
    validator<TInput, TOutput = TInput>(fn: (input: TInput) => TOutput): {
      handler<TOut>(
        fn: (ctx: { data: TOutput }) => Promise<TOut> | TOut
      ): (ctx?: { data: TInput }) => Promise<TOut>;
    };
    inputValidator<TInput, TOutput = TInput>(fn: (input: TInput) => TOutput): {
      handler<TOut>(
        fn: (ctx: { data: TOutput }) => Promise<TOut> | TOut
      ): (ctx?: { data: TInput }) => Promise<TOut>;
    };
  };
  export function createMiddleware(_opts?: { type?: 'function' | 'request' }): {
    server<TOut>(
      fn: (ctx: {
        next: (args?: { readonly context?: Record<string, unknown> }) => Promise<TOut>;
      }) => Promise<TOut>
    ): unknown;
  };
}
declare module '@tanstack/react-start/server' {
  export function getCookie(name: string): string | undefined;
  export function setCookie(name: string, value: string, opts?: Record<string, unknown>): void;
  export function getRequest(): Request;
  export function getRequestHeader(name: string): string | undefined;
}
declare module '@tanstack/react-router' {
  export function redirect(opts: {
    to?: string;
    href?: string;
    search?: Record<string, unknown>;
    [key: string]: unknown;
  }): never;
  export function isRedirect(err: unknown): boolean;
  export function Link(props: {
    readonly to: string;
    readonly params?: Readonly<Record<string, string>>;
    readonly preload?: string | boolean;
    readonly className?: string;
    readonly onClick?: (e: unknown) => void;
    readonly children?: unknown;
    readonly [key: string]: unknown;
  }): any;
  export function useLocation<T = { readonly pathname: string; readonly href: string }>(opts?: {
    readonly select?: (loc: { readonly pathname: string; readonly href: string }) => T;
  }): T;
  export function useRouterState<T = string>(opts?: {
    readonly select?: (state: { location: { pathname: string } }) => T;
  }): T;
  export function useRouter(): {
    readonly navigate: (opts: Record<string, unknown>) => Promise<void>;
    readonly invalidate: () => Promise<void>;
  };
  export function createFileRoute<TPath extends string = string>(
    path: TPath
  ): <TData = unknown>(config: {
    beforeLoad?: (ctx: { location: { href: string } }) => Promise<unknown> | unknown;
    loader?: (ctx: {
      context?: unknown;
      params: Record<string, string | undefined>;
    }) => Promise<TData> | TData;
    errorComponent?: (props: { readonly error: Error }) => any;
    component?: () => any;
    server?: {
      readonly handlers?: Readonly<
        Record<
          string,
          (ctx: {
            readonly request: Request;
            readonly params: Record<string, string | undefined>;
          }) => Promise<Response> | Response
        >
      >;
    };
  }) => {
    readonly useLoaderData: () => any;
    readonly useParams: () => Record<string, string>;
  };
}
`;

const AMBIENT_MINIMAL_FETCH_CORE_DTS = `
type RequestCredentials = 'omit' | 'same-origin' | 'include';
type BodyInit = string | ArrayBuffer | Uint8Array;
type HeadersInit =
  | Headers
  | ReadonlyArray<readonly [string, string]>
  | Readonly<Record<string, string>>;

interface AbortSignal {
  readonly aborted: boolean;
  addEventListener(type: string, listener: () => void, options?: { readonly once?: boolean }): void;
  removeEventListener(type: string, listener: () => void): void;
}

declare class AbortController {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}

declare class Headers {
  constructor(init?: HeadersInit);
  append(name: string, value: string): void;
  get(name: string): string | null;
  has(name: string): boolean;
  set(name: string, value: string): void;
  forEach(callback: (value: string, key: string) => void): void;
}

interface RequestInit {
  readonly method?: string;
  readonly headers?: HeadersInit;
  readonly body?: BodyInit | null;
  readonly credentials?: RequestCredentials;
  readonly signal?: AbortSignal;
}

interface ReadableStreamReadResult<T> {
  readonly done: boolean;
  readonly value?: T;
}

interface ReadableStreamDefaultReader<T> {
  read(): Promise<ReadableStreamReadResult<T>>;
  cancel(reason?: unknown): Promise<void>;
}

interface ReadableStream<T = Uint8Array> {
  getReader(): ReadableStreamDefaultReader<T>;
}

declare class Response {
  constructor(
    body?: BodyInit | ReadableStream<Uint8Array> | null,
    init?: { status?: number; statusText?: string; headers?: HeadersInit }
  );
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

declare class URLSearchParams {
  constructor(init?: string | Readonly<Record<string, string>>);
  set(name: string, value: string): void;
  get(name: string): string | null;
  entries(): IterableIterator<readonly [string, string]>;
  toString(): string;
}
`;

export const AMBIENT_MINIMAL_FETCH_DTS = [
  AMBIENT_MINIMAL_FETCH_CORE_DTS,
  `
type RequestInfo = Request | string | URL;

declare class Request {
  constructor(input: RequestInfo, init?: RequestInit);
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly signal: AbortSignal;
}

declare class URL {
  constructor(url: string, base?: string);
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  toString(): string;
}

declare class TextDecoder {
  decode(input?: Uint8Array, options?: { readonly stream?: boolean }): string;
}

declare function fetch(input: RequestInfo, init?: RequestInit): Promise<Response>;
`,
].join('\n');

export const AMBIENT_NEXTJS_APP_DTS = [
  AMBIENT_NEXTJS_DTS,
  AMBIENT_REACT_DTS,
  AMBIENT_TANSTACK_QUERY_DTS,
].join('\n');

export const AMBIENT_TANSTACK_APP_DTS = [
  AMBIENT_CSS_DTS,
  AMBIENT_REACT_DTS,
  AMBIENT_TANSTACK_ROUTER_DTS,
  AMBIENT_TANSTACK_QUERY_DTS,
].join('\n');

export const AMBIENT_REACT_AND_TANSTACK_FRAMEWORK_DTS = [
  AMBIENT_NEXTJS_DTS,
  AMBIENT_REACT_DTS,
  AMBIENT_TANSTACK_ROUTER_DTS,
  AMBIENT_TANSTACK_QUERY_DTS,
].join('\n');

export const AMBIENT_ALL_FRAMEWORKS_DTS = [
  AMBIENT_NEXTJS_DTS,
  AMBIENT_REACT_DTS,
  AMBIENT_TANSTACK_ROUTER_DTS,
  AMBIENT_TANSTACK_QUERY_DTS,
].join('\n');
