import * as Sentry from '@sentry/nextjs';
import type { IHttpError } from '@teable/core';
import type { IUser } from '@teable/sdk';
import dayjs from 'dayjs';
import timezone from 'dayjs/plugin/timezone';
import utc from 'dayjs/plugin/utc';
import type { AppContext, AppProps as NextAppProps } from 'next/app';
import App from 'next/app';
import Head from 'next/head';
import type { SSRConfig } from 'next-i18next';
import { appWithTranslation } from 'next-i18next';
import { useEffect } from 'react';
import { CookieConsentBanner } from '@/components/CookieConsentBanner';
import { Guide } from '@/components/Guide';
import { GoogleAnalytics, MetaPixel, PostHog, Umami } from '@/components/Metrics';
import { OverlayScrollbar } from '@/components/OverlayScrollbar';
import RouterProgressBar from '@/components/RouterProgress';
import { SideBarScript } from '@/features/app/components/sidebar/SideBarScript';
import { useMobileServiceWorker } from '@/features/app/hooks/useMobileServiceWorker';
import { HttpErrorPage } from '@/features/system/pages';
import { withRawKeyReport } from '@/lib/i18n/reportRawKeys';
import { useCompleteTrimmedBundles } from '@/lib/i18n/useCompleteTrimmedBundles';
import type { IServerEnv } from '@/lib/server-env';
import type { NextPageWithLayout } from '@/lib/type';
import { colors } from '@/themes/colors';
import { getColorsCssVariablesText } from '@/themes/utils';
import nextI18nextConfig from '../../next-i18next.config.js';
import { AppProviders } from '../AppProviders';
import '@glideapps/glide-data-grid/dist/index.css';
import 'react-grid-layout/css/styles.css';
import 'react-resizable/css/styles.css';
import 'reactflow/dist/style.css';

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * Import global styles, global css or polyfills here
 * i.e.: import '@/assets/theme/style.scss'
 */
import '../styles/global.css';

import '@fontsource-variable/inter/index.css';

// Workaround for https://github.com/zeit/next.js/issues/8592
export type AppProps<T> = NextAppProps<T> & {
  /** Will be defined only is there was an error */
  err?: Error;
};

type AppPropsWithLayout = AppProps<
  {
    user?: IUser;
    env?: IServerEnv;
    err?: Error;
    httpError?: IHttpError;
  } & SSRConfig
> & {
  Component: NextPageWithLayout;
};

/**
 * @link https://nextjs.org/docs/advanced-features/custom-app
 */
const MyApp = (appProps: AppPropsWithLayout) => {
  const { Component, err: nextJsError, pageProps } = appProps;
  const { user, env = {}, err: pageError, httpError } = pageProps;
  useCompleteTrimmedBundles(pageProps._nextI18Next);
  const appBuildVersion = env.buildVersion ?? process.env.APP_VERSION ?? 'develop';
  // Use the layout defined at the page level, if available
  const getLayout = Component.getLayout ?? ((page) => page);
  useEffect(() => {
    Sentry.setUser(user ? { id: user.id, email: user.email } : null);
  }, [user]);

  // Mobile app-shell service worker: only inside the native app's WebView.
  useMobileServiceWorker();

  return (
    <>
      <AppProviders env={env}>
        <Head>
          <meta
            name="viewport"
            content="width=device-width,viewport-fit=cover, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no"
          />
          <style>{getColorsCssVariablesText(colors)}</style>
        </Head>
        <CookieConsentBanner enabled={Boolean(env.posthogKey || env.gaId || env.metaPixelId)} />
        <Umami umamiWebSiteId={env.umamiWebSiteId} umamiUrl={env.umamiUrl} user={user} />
        <GoogleAnalytics gaId={env.gaId} user={user} />
        <PostHog
          posthogKey={env.posthogKey}
          posthogHost={env.posthogHost}
          posthogWebHost={env.posthogWebHost}
          posthogUiHost={env.posthogUiHost}
          user={user}
        />
        <MetaPixel metaPixelId={env.metaPixelId} />
        <SideBarScript />
        <script
          dangerouslySetInnerHTML={{
            __html: `
              window.version=${JSON.stringify(appBuildVersion)};
              window.__TE__=${JSON.stringify(env)};
            `,
          }}
        />
        {/* Workaround for https://github.com/vercel/next.js/issues/8592 */}
        {httpError && [402, 403].includes(httpError.status) ? (
          <HttpErrorPage httpError={httpError} />
        ) : (
          getLayout(<Component {...pageProps} err={nextJsError || pageError} />, {
            ...pageProps,
          })
        )}
      </AppProviders>
      {user && <Guide user={user} />}
      <RouterProgressBar />
      <OverlayScrollbar />
    </>
  );
};

/**
 * Generally don't enable getInitialProp if you don't need to,
 * all your pages will be served server-side (no static optimizations).
 */

MyApp.getInitialProps = async (appContext: AppContext) => {
  // calls page's `getInitialProps` and fills `appProps.pageProps`
  const appProps = await App.getInitialProps(appContext);
  return { ...appProps };
};

export default appWithTranslation(MyApp, withRawKeyReport(nextI18nextConfig));
