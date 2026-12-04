declare module 'next/cache' {
  export function revalidateTag(tag: string, profile?: string): void;
  export function unstable_cache<T extends (...args: never[]) => Promise<unknown>>(
    cb: T,
    keyParts?: ReadonlyArray<string>,
    options?: {
      readonly revalidate?: number | false;
      readonly tags?: ReadonlyArray<string>;
    }
  ): T;
}
declare module 'next/navigation' {
  export function useRouter(): {
    push(href: string): void;
    replace(href: string): void;
    refresh(): void;
    back(): void;
  };
}

declare module 'react' {
  export type ReactNode = unknown;
  export interface Context<T> {
    readonly Provider: (props: { readonly value: T; readonly children?: ReactNode }) => ReactNode;
  }
  export function createContext<T>(defaultValue: T): Context<T>;
  export function useContext<T>(context: Context<T>): T;
  export function useMemo<T>(factory: () => T, deps: ReadonlyArray<unknown>): T;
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
    readonly [dataAttr: `data-${string}`]: unknown;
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
  export function jsx(type: unknown, props: unknown): unknown;
  export function jsxs(type: unknown, props: unknown): unknown;
  export const Fragment: unknown;
}

declare module '@tanstack/react-query' {
  export class QueryClient {
    constructor(config?: Record<string, unknown>);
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
    readonly queryFn: () => Promise<TQueryFnData>;
    readonly initialData?: TData;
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
