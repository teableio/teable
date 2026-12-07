import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import enCommon from '@teable/common-i18n/src/locales/en/common.json';
import enOAuth from '@teable/common-i18n/src/locales/en/oauth.json';
import { teableNextCliOAuthApp } from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import type { DeviceAppGetVo } from '@teable/openapi';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react/pure';
import { createInstance } from 'i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OAuthDevicePage } from './OAuthDevicePage';

const i18n = createInstance();
const router: { query: Record<string, string> } = { query: {} };
const deviceAppGet = vi.fn<(userCode: string) => Promise<{ data: DeviceAppGetVo }>>();
const deviceDecision = vi.fn(async (_ro: { userCode: string; approve: boolean }) => ({}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: i18n.getFixedT('en'), i18n }),
}));
vi.mock('next/router', () => ({ useRouter: () => router }));
vi.mock('@teable/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenApi>()),
  deviceAppGet: (userCode: string) => deviceAppGet(userCode),
  deviceDecision: (ro: { userCode: string; approve: boolean }) => deviceDecision(ro),
}));
vi.mock('@teable/sdk/hooks', () => ({
  useSession: () => ({ user: { id: 'usr1', name: 'Boris', email: 'boris@example.com' } }),
}));
vi.mock('@/features/app/hooks/usePreviewUrl', () => ({
  usePreviewUrl: () => (path: string) => path,
}));
vi.mock('@/components/TeableLogo', () => ({ TeableLogo: () => null }));
vi.mock('@/features/app/components/oauth/OAuthScope', () => ({ OAuthScope: () => null }));

beforeAll(async () => {
  await i18n.init({
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'common',
    resources: { en: { common: enCommon, oauth: enOAuth } },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  router.query = {};
});

const nextCli: DeviceAppGetVo = {
  name: teableNextCliOAuthApp.name,
  homepage: teableNextCliOAuthApp.homepage,
  scopes: teableNextCliOAuthApp.scopes,
  summary: 'teableNextCli',
};
const otherApp: DeviceAppGetVo = {
  name: 'Some app',
  homepage: 'https://example.com',
  scopes: ['record|read'],
};

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OAuthDevicePage />
    </QueryClientProvider>
  );

describe('OAuthDevicePage', () => {
  it('opens the teable-next CLI`s link on one screen, and allows it with one click', async () => {
    router.query = { code: 'bcdfghjk' };
    deviceAppGet.mockResolvedValue({ data: nextCli });

    renderPage();

    expect(
      await screen.findByText('Allow teable-next CLI to use your account?')
    ).toBeInTheDocument();
    expect(deviceAppGet).toHaveBeenCalledWith('BCDF-GHJK');
    // The code to compare with what the CLI showed, what it can do, and the warning.
    expect(screen.getByText('BCDF-GHJK')).toBeInTheDocument();
    for (const ability of ['ability1', 'ability2', 'ability3'] as const) {
      expect(screen.getByText(enOAuth.deviceSummary.teableNextCli[ability])).toBeInTheDocument();
    }
    expect(screen.getByText(enOAuth.deviceSummary.teableNextCli.warning)).toBeInTheDocument();
    // No scope list: the plain account stands in for it.
    expect(screen.queryByText(enOAuth.decision.scopes)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: enOAuth.deviceSummary.allow }));

    await waitFor(() =>
      expect(deviceDecision).toHaveBeenCalledWith({ userCode: 'BCDF-GHJK', approve: true })
    );
    expect(await screen.findByText(enOAuth.device.approvedTitle)).toBeInTheDocument();
  });

  it('asks for any other app`s code to be typed, even when a link carries it', async () => {
    router.query = { code: 'BCDF-GHJK' };
    deviceAppGet.mockResolvedValue({ data: otherApp });

    renderPage();

    await waitFor(() => expect(deviceAppGet).toHaveBeenCalledWith('BCDF-GHJK'));
    expect(await screen.findByText(enOAuth.device.title)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('XXXX-XXXX')).toHaveValue('');
    expect(screen.queryByRole('button', { name: enOAuth.decision.authorize })).toBeNull();
    expect(deviceDecision).not.toHaveBeenCalled();
  });

  it('shows the typed code`s app on its own screen', async () => {
    deviceAppGet.mockResolvedValue({ data: otherApp });

    renderPage();
    fireEvent.change(screen.getByPlaceholderText('XXXX-XXXX'), { target: { value: 'bcdfghjk' } });
    fireEvent.click(screen.getByRole('button', { name: enOAuth.device.submit }));

    expect(
      await screen.findByRole('button', { name: enOAuth.decision.authorize })
    ).toBeInTheDocument();
    expect(deviceAppGet).toHaveBeenCalledWith('BCDF-GHJK');
  });
});
