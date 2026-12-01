import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { expectNoAxeViolations, renderUI } from '../test/harness';
import DownloadApps from './DownloadApps';

const MANIFEST = {
  apps: [
    {
      platform: 'android',
      version: '1.4.0',
      file: 'neronet-1.4.0.apk',
      size_bytes: 24_117_248,
      sha256: 'abc123def456'
    }
  ]
};

function stubFetch(answer: () => Response) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => answer());
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderApps(theme: 'light' | 'dark' = 'light') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderUI(
    <QueryClientProvider client={client}>
      <DownloadApps />
    </QueryClientProvider>,
    { theme }
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DownloadApps', () => {
  it('lists published apps with size and check code', async () => {
    const fetchMock = stubFetch(
      () => new Response(JSON.stringify(MANIFEST), { status: 200, headers: { 'content-type': 'application/json' } })
    );

    renderApps();

    const link = await screen.findByRole('link', { name: 'Download for Android' });
    expect(link).toHaveAttribute('href', '/downloads/neronet-1.4.0.apk');
    expect(screen.getByText(/NeroNet for Android, version 1\.4\.0/)).toBeInTheDocument();
    expect(screen.getByText('Check code (SHA-256): abc123def456')).toBeInTheDocument();
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(/\/downloads\/manifest\.json$/);
  });

  const WINDOWS = {
    platform: 'windows',
    version: '0.1.0',
    file: 'NeroNet-App-0.1.0-x64.msi',
    size_bytes: 9_000_000,
    sha256: 'aaa111'
  };
  const LINUX = {
    platform: 'linux',
    version: '1.2.3',
    file: 'neronet-app_1.2.3_amd64.deb',
    size_bytes: 5_900_000,
    sha256: 'bbb222'
  };

  it('offers Windows and says honestly that an unsigned installer shows an unknown publisher', async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ apps: [WINDOWS] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    renderApps();
    const link = await screen.findByRole('link', { name: 'Download for Windows' });
    expect(link).toHaveAttribute('href', '/downloads/NeroNet-App-0.1.0-x64.msi');
    expect(
      screen.getByText(/Windows will show "unknown publisher"\. This is normal until the app is signed\./)
    ).toBeInTheDocument();
  });

  it('drops the unknown-publisher line once the manifest says the installer is signed', async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ apps: [{ ...WINDOWS, signed: true }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    renderApps();
    await screen.findByRole('link', { name: 'Download for Windows' });
    expect(screen.queryByText(/unknown publisher/)).toBeNull();
  });

  it('shows the install command under Linux, built from the published file name', async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ apps: [LINUX] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    renderApps();
    await screen.findByRole('link', { name: 'Download for Linux' });
    expect(screen.getByText('sudo apt install ./neronet-app_1.2.3_amd64.deb')).toBeInTheDocument();
    expect(screen.queryByText(/unknown publisher/)).toBeNull();
  });

  it('is accessible with Windows and Linux listed', async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ apps: [WINDOWS, LINUX] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    );
    const view = renderApps('dark');
    await screen.findByRole('link', { name: 'Download for Linux' });
    await expectNoAxeViolations(view.container, 'dark');
  });

  it('shows the well-formed apps even when another entry in the manifest is malformed', async () => {
    const mixed = { apps: [{ platform: 'windows', version: 3 }, ...MANIFEST.apps] };
    stubFetch(
      () => new Response(JSON.stringify(mixed), { status: 200, headers: { 'content-type': 'application/json' } })
    );

    renderApps();

    expect(await screen.findByRole('link', { name: 'Download for Android' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download for Windows' })).toBeNull();
  });

  it('an HTML answer (SPA fallback) counts as not published', async () => {
    stubFetch(
      () => new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } })
    );

    renderApps();

    await waitFor(() =>
      expect(
        screen.getByText('NeroNet for Windows is not published yet. Use the WireGuard app for now.')
      ).toBeInTheDocument()
    );
    expect(screen.queryByRole('link', { name: 'Download for Android' })).toBeNull();
  });

  it('a failed request counts as not published, and iOS always points to the WireGuard app', async () => {
    stubFetch(() => new Response('gone', { status: 404 }));

    renderApps();

    await waitFor(() =>
      expect(
        screen.getByText('NeroNet for macOS is not published yet. Use the WireGuard app for now.')
      ).toBeInTheDocument()
    );
    const appStore = screen.getByRole('link', { name: /WireGuard on the App Store/ });
    expect(appStore).toHaveAttribute('href', 'https://apps.apple.com/app/wireguard/id1441195209');
    expect(appStore).toHaveAttribute('rel', 'noopener noreferrer');
    expect(appStore).toHaveAttribute('target', '_blank');
    expect(screen.getByText(/On iPhone and iPad, install the official WireGuard app/)).toBeInTheDocument();
  });

  it('is accessible in both themes', async () => {
    stubFetch(
      () => new Response(JSON.stringify(MANIFEST), { status: 200, headers: { 'content-type': 'application/json' } })
    );

    const light = renderApps('light');
    await screen.findByRole('link', { name: 'Download for Android' });
    await expectNoAxeViolations(light.container, 'light');
    light.unmount();

    const dark = renderApps('dark');
    await screen.findByRole('link', { name: 'Download for Android' });
    await expectNoAxeViolations(dark.container, 'dark');
    dark.unmount();
  });
});
