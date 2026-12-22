import type { ParsedUrlQuery } from 'node:querystring';
import { HttpError, isAnonymous } from '@teable/core';
import type {
  GetServerSidePropsContext,
  GetServerSidePropsResult,
  PreviewData,
  GetServerSideProps as NextGetServerSideProps,
} from 'next';
import { getUserMe } from '@/backend/api/rest/get-user';
import { providersAll } from '@/features/auth/components/SocialAuth';
import { isValidRedirectPath } from './isValidRedirectPath';
import { getUnauthenticatedRedirect, markReturningUser } from './returning-user-cookie';
import { SIGNED_OUT_QUERY } from './signed-out';

/* eslint-disable @typescript-eslint/no-explicit-any */
type GetServerSideProps<
  P extends { [key: string]: any } = { [key: string]: any },
  Q extends ParsedUrlQuery = ParsedUrlQuery,
  D extends PreviewData = PreviewData,
> = (context: GetServerSidePropsContext<Q, D>) => Promise<GetServerSidePropsResult<P>>;

export default function ensureLogin<P extends { [key: string]: any }>(
  handler: GetServerSideProps<P, ParsedUrlQuery, PreviewData>,
  isLoginPage?: boolean,
  options?: { parallelHandler?: boolean }
): NextGetServerSideProps<P> {
  // eslint-disable-next-line sonarjs/cognitive-complexity
  return async (context: GetServerSidePropsContext) => {
    if (options?.parallelHandler && !isLoginPage) {
      return ensureLoginParallel(handler, context);
    }
    const req = context.req;
    let props: { [key: string]: any } = {};
    try {
      const user = await getUserMe(req?.headers.cookie);
      props['user'] = user;
      if (!isAnonymous(user?.id)) {
        markReturningUser(context);
      }
      // User is logged in, redirect to home page if on login page
      if (!isAnonymous(user?.id) && isLoginPage) {
        const redirect = context.query.redirect;
        // The affiliate token no longer rides redirect URLs — it lives in the
        // first-party `teable_affiliate_via` cookie (see src/proxy.ts), which every
        // downstream consumer (Rewardful bridge, backend attribution) reads.
        const destination =
          typeof redirect === 'string' && isValidRedirectPath(redirect) ? redirect : '/space';

        return {
          redirect: {
            destination,
            permanent: false,
          },
        };
      }
      // User is not logged in, redirect to social auth if on login page
      if (isLoginPage) {
        const result = redirectSocialAuth(req);
        if (result) {
          return result;
        }
      }
    } catch (error) {
      if (error instanceof HttpError) {
        if (isLoginPage) {
          // User is not logged in, handle login page
          return redirectSocialAuth(req) || handler(context);
        }
        if (error.status < 500 && error.status >= 400) {
          // User is not logged in: sign-in for returning browsers, sign-up otherwise
          return {
            redirect: {
              destination: getUnauthenticatedRedirect(req),
              permanent: false,
            },
          };
        }
      }

      console.error('ensureLogin: ', error);
      // Workaround for https://github.com/zeit/next.js/issues/8592
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      props['err'] = (error as any)?.message;
    }

    const res = await handler(context);
    if ('props' in res) {
      props = {
        ...(await res.props),
        ...props,
      };
    }

    return {
      ...res,
      props: props as P,
    };
  };
}
// The user lookup only gates the login redirect, so it doesn't have to block
// the handler's own requests — those fail with 401 on their own (and withAuthSSR
// already redirects to sign up) when the session is invalid.
async function ensureLoginParallel<P extends { [key: string]: any }>(
  handler: GetServerSideProps<P, ParsedUrlQuery, PreviewData>,
  context: GetServerSidePropsContext
): Promise<GetServerSidePropsResult<P>> {
  const req = context.req;
  let props: { [key: string]: any } = {};
  const [userResult, handlerResult] = await Promise.allSettled([
    getUserMe(req?.headers.cookie),
    handler(context),
  ]);

  if (userResult.status === 'fulfilled') {
    props['user'] = userResult.value;
    if (!isAnonymous(userResult.value?.id)) {
      markReturningUser(context);
    }
  } else {
    const error = userResult.reason;
    if (error instanceof HttpError && error.status < 500 && error.status >= 400) {
      return {
        redirect: {
          destination: getUnauthenticatedRedirect(req),
          permanent: false,
        },
      };
    }
    console.error('ensureLogin: ', error);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    props['err'] = (error as any)?.message;
  }

  if (handlerResult.status === 'rejected') {
    throw handlerResult.reason;
  }
  const res = handlerResult.value;
  if ('props' in res) {
    props = {
      ...(await res.props),
      ...props,
    };
  }
  return {
    ...res,
    props: props as P,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// Explicit opt-in on the destination only. Start the normal OIDC flow, including
// the provider's own MFA, state cookie and callback. No source token is accepted.
// Pin the issuer so replacing the provider cannot silently change this behavior.
function usesChinaProjectSso(redirect: string | null): boolean {
  const issuer = process.env.TEABLE_NEXT_CHINA_SSO_ISSUER;
  if (
    !redirect ||
    process.env.PUBLIC_ORIGIN?.replace(/\/$/, '') !== 'https://app.teable.cn' ||
    !issuer?.startsWith('https://') ||
    issuer !== process.env.BACKEND_OIDC_ISSUER ||
    !process.env.TEABLE_NEXT_SPACES?.trim()
  )
    return false;
  if (/^\/projects\/bse[a-zA-Z0-9]{16}\/?$/.test(redirect)) return true;
  const create = /^\/space\/(spc[a-zA-Z0-9]{16})\?view=projects(?:&newProject=cn)?$/.exec(redirect);
  return (
    !!create && process.env.TEABLE_NEXT_SPACES.split(',').some((id) => id.trim() === create[1])
  );
}

// Keep the ordinary single-provider rule for all other sign-in destinations.
function redirectSocialAuth(req: GetServerSidePropsContext['req']) {
  const query = new URLSearchParams(req?.url?.split('?')[1] ?? '');
  // The user just signed out: show the login page, the provider would sign them back in.
  if (query.get(SIGNED_OUT_QUERY) === '1') return undefined;
  const rawRedirect = query.get('redirect');
  const redirect = rawRedirect && isValidRedirectPath(rawRedirect) ? rawRedirect : null;
  const envProviders = process.env.SOCIAL_AUTH_PROVIDERS?.split(',') ?? [];
  const envPasswordLoginDisabled = process.env.PASSWORD_LOGIN_DISABLED === 'true';
  const projectSso = envProviders.includes('oidc') && usesChinaProjectSso(redirect);
  if (projectSso || (envPasswordLoginDisabled && envProviders.length === 1)) {
    const providerId = projectSso ? 'oidc' : envProviders[0];
    const provider = providersAll.find((item) => item.id === providerId);

    if (provider?.authUrl)
      return {
        redirect: {
          destination: redirect
            ? `${provider.authUrl}?redirect_uri=${encodeURIComponent(redirect)}`
            : provider.authUrl,
          permanent: false,
        },
      };
  }
}
