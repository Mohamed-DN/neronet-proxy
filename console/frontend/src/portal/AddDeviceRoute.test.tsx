import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { expectNoAxeViolations, renderUI } from '../test/harness';
import AddDeviceRoute from './AddDeviceRoute';
import { POLL_MS, SLOW_AFTER_MS } from './AddResult';

const flags = vi.hoisted(() => ({ noCrypto: false }));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1', username: 'anna', role: 'user' }, role: null, isAuthenticated: true })
}));

// Real key generation everywhere except where a test asks for a browser that cannot make keys.
vi.mock('../devices/keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../devices/keys')>();
  return {
    ...actual,
    generateDeviceKeys: async (...args: Parameters<typeof actual.generateDeviceKeys>) => {
      if (flags.noCrypto) throw new actual.KeyGenerationUnavailable();
      return actual.generateDeviceKeys(...args);
    }
  };
});

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn(async (_value: string, _options: unknown) => 'data:image/png;base64,AAA') }
}));

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
  linux: 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0'
};

const DEVICE = {
  device_id: 'dev-1',
  name: 'Work phone',
  overlay_ipv4: '100.64.0.9',
  overlay_ipv6: null,
  gateway: { public_key: 'GATEWAYPUBLICKEY0000000000000000000000000=', endpoint: 'gw.example.net:51820' },
  allowed_ips: ['100.64.0.0/10'],
  dns: ['100.100.100.100'],
  search_domain: 'acme.example.com',
  console_url: 'https://console.example.net',
  dns_name: 'work-phone.acme.example.com'
};

const NO_EXITS = { can_choose: false, self_service: false, exits: [] };
const EXITS = {
  can_choose: true,
  self_service: false,
  exits: [
    { node_id: 'node-home', name: 'Home', kind: 'gateway', online: true },
    { node_id: 'node-fr', name: 'Paris', kind: 'node', online: false }
  ]
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface Api {
  registerStatus: number;
  registerBody: unknown;
  exits: unknown;
  nodes: unknown[];
  manifest: unknown;
  gateway: boolean;
  methods: unknown[] | null;
}

const api: Api = {
  registerStatus: 201,
  registerBody: DEVICE,
  gateway: true,
  exits: NO_EXITS,
  nodes: [],
  manifest: null,
  methods: null
};

/** Answers the exits, the registration, the device list and the app manifest; anything else is not found. */
function stubApi(overrides: Partial<Api> = {}) {
  Object.assign(
    api,
    {
      registerStatus: 201,
      registerBody: DEVICE,
      exits: NO_EXITS,
      nodes: [],
      manifest: null,
      methods: null,
      gateway: true
    },
    overrides
  );
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (/\/devices\/exits$/.test(url)) return json(200, api.exits);
    if (/\/devices\/profile\/methods$/.test(url) && api.methods)
      return json(200, { default: 'wireguard', methods: api.methods, gateway: api.gateway });
    if (/\/devices\/profile$/.test(url) && init?.method === 'POST') return json(api.registerStatus, api.registerBody);
    if (/\/nodes$/.test(url)) return json(200, { nodes: api.nodes });
    if (url.endsWith('/downloads/manifest.json') && api.manifest) return json(200, api.manifest);
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** The requests that write: the registration. */
function writes(fetchMock: ReturnType<typeof stubApi>) {
  return fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
}

function setUserAgent(ua: string) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
}

function renderAdd(theme: 'light' | 'dark' = 'light', state?: unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return renderUI(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[{ pathname: '/me/add', state }]}>
        <Routes>
          <Route path="/me/add" element={<AddDeviceRoute />} />
          <Route path="/me" element={<p>My devices page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
    { theme }
  );
}

/** The test browser's Blob has no text(). */
const readBlob = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });

/** The page's own failure message, found by its words: FormField also renders an empty role="alert" beside the name. */
async function alertWith(text: RegExp): Promise<HTMLElement> {
  const message = await screen.findByText(text);
  const alert = message.closest<HTMLElement>('[role="alert"]');
  expect(alert).not.toBeNull();
  return alert as HTMLElement;
}

/** The live region that says waiting, slow or connected (the toast region is a status too). */
function waitStatus(): HTMLElement {
  const found = screen.getAllByRole('status').find((el) => el.hasAttribute('data-state'));
  expect(found).toBeDefined();
  return found as HTMLElement;
}

/** Picks a device and creates the access, as a person would. */
async function createFor(platform: RegExp | null, user = userEvent.setup()) {
  if (platform) await user.click(screen.getByRole('radio', { name: platform }));
  await user.click(screen.getByRole('radio', { name: /^Only me/ }));
  await user.click(screen.getByRole('button', { name: 'Create connection' }));
  return user;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  flags.noCrypto = false;
});

describe('AddDeviceRoute, step 1', () => {
  it('asks which device first, with a big choice for each, and pre-selects the one in use', async () => {
    setUserAgent(UA.iphone);
    stubApi();
    renderAdd();

    expect(screen.getByText('Device')).toBeInTheDocument();
    const devices = within(screen.getByRole('group', { name: 'Device' }));
    expect(devices.getAllByRole('radio').map((r) => r.getAttribute('value'))).toEqual([
      'ios',
      'android',
      'windows',
      'macos',
      'linux'
    ]);
    expect(screen.getByRole('radio', { name: /iPhone or iPad/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /Windows/ })).not.toBeChecked();
    // One primary button, and the name is filled in but secondary and editable.
    expect(screen.getAllByRole('button', { name: 'Create connection' })).toHaveLength(1);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue("anna's iPhone");
  });

  it('follows the chosen device with the suggested name until the person writes their own', async () => {
    setUserAgent(UA.windows);
    stubApi();
    renderAdd();
    const user = userEvent.setup();
    const name = screen.getByRole('textbox', { name: 'Name' });
    expect(name).toHaveValue("anna's PC");

    await user.click(screen.getByRole('radio', { name: /Android/ }));
    expect(name).toHaveValue("anna's Android");

    await user.clear(name);
    await user.type(name, 'Mum phone');
    await user.click(screen.getByRole('radio', { name: /Mac/ }));
    expect(name).toHaveValue('Mum phone');
  });

  it('asks instead of guessing when the browser says nothing useful', async () => {
    setUserAgent('SomethingElse/1.0');
    const fetchMock = stubApi();
    renderAdd();

    expect(screen.getAllByRole('radio').some((r) => (r as HTMLInputElement).checked)).toBe(false);
    await createFor(null);

    expect(await screen.findByText('Choose the device.')).toBeInTheDocument();
    expect(writes(fetchMock)).toHaveLength(0);
  });

  it('shows no jargon before anything is created', async () => {
    setUserAgent(UA.iphone);
    stubApi({ exits: EXITS });
    const { container } = renderAdd();
    await screen.findByRole('switch');

    expect(container.textContent ?? '').not.toMatch(
      /\b(key|exit|gateway|endpoint|handshake|CIDR|port|wstunnel|PowerShell|access code|private IPs)\b/i
    );
  });
});

describe('AddDeviceRoute, the access', () => {
  it('no request contains the private key and nothing is stored', async () => {
    setUserAgent(UA.windows);
    const fetchMock = stubApi();
    const qrcode = (await import('qrcode')).default;
    renderAdd();

    await createFor(/Android/);
    await screen.findByRole('img', { name: "QR code for anna's Android" });

    const config = String(vi.mocked(qrcode.toDataURL).mock.calls.at(-1)?.[0]);
    const privateKey = /PrivateKey = (\S+)/.exec(config)?.[1];
    expect(privateKey).toBeTruthy();
    expect(
      config.startsWith(
        '# NeroNet-Profile: 1\n# NeroNet-Console: https://console.example.net\n# NeroNet-Device: dev-1\n'
      )
    ).toBe(true);
    expect(config).toContain('# NeroNet-DNS-Name: work-phone.acme.example.com\n[Interface]');

    // Exactly one write, with exactly the four fields the server may see.
    expect(writes(fetchMock)).toHaveLength(1);
    expect(String(writes(fetchMock)[0]?.[0])).toMatch(/\/devices\/profile$/);
    const sent = String((writes(fetchMock)[0]?.[1] as RequestInit).body);
    expect(Object.keys(JSON.parse(sent)).sort()).toEqual(['name', 'only_me', 'preshared_key', 'public_key']);
    expect(sent).not.toContain(privateKey as string);

    const stored = [
      ...Object.keys(localStorage),
      ...Object.values(localStorage),
      ...Object.keys(sessionStorage),
      ...Object.values(sessionStorage)
    ].join(' ');
    expect(stored).not.toContain(privateKey as string);
    expect(window.location.href).not.toContain(privateKey as string);
  });

  it('on the same phone it offers the file and the exact steps, not a QR code it cannot scan', async () => {
    setUserAgent(UA.android);
    stubApi();
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:config'), revokeObjectURL: vi.fn() }));
    renderAdd();

    const user = await createFor(null);

    expect(await screen.findByRole('heading', { level: 2, name: 'Connect Android' })).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText(/choose "Import from file or archive"/)).toBeInTheDocument();
    expect(screen.getByText(/Turn on the switch next to the connection/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Get WireGuard/ })).toHaveAttribute(
      'href',
      'https://play.google.com/store/apps/details?id=com.wireguard.android'
    );

    await user.click(screen.getByRole('button', { name: 'Download the file' }));
    expect(downloads).toContain('anna-s-android.conf');
  });

  it('on a computer, adding a phone shows a large QR code with the scan instruction', async () => {
    setUserAgent(UA.windows);
    stubApi();
    renderAdd();

    await createFor(/iPhone or iPad/);

    expect(await screen.findByRole('img', { name: "QR code for anna's iPhone" })).toBeInTheDocument();
    expect(screen.getByText('Scan with the WireGuard app on your phone.')).toBeInTheDocument();
    expect(screen.getByText(/choose "Create from QR code"/)).toBeInTheDocument();
    expect(screen.getByText(/confirm when iPhone asks/)).toBeInTheDocument();
  });

  it('says before the form that no gateway serves phones yet, instead of after it', async () => {
    stubApi({ methods: [{ id: 'wireguard' }], gateway: false });
    renderAdd();
    expect(await screen.findByText(/An administrator first has to choose/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create/ })).toBeNull();
    // A member cannot choose one, so there is no button to where it is chosen.
    expect(screen.queryByRole('link', { name: 'Open Settings' })).toBeNull();
  });

  it('adding a computer from a phone gives a file to carry over, since a computer app cannot scan a screen', async () => {
    setUserAgent(UA.android);
    stubApi();
    renderAdd();

    await createFor(/Windows/);

    await screen.findByRole('heading', { level: 2, name: 'Connect Windows' });
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText(/pass it to the other device privately/)).toBeInTheDocument();
    expect(screen.queryByText(/AirDrop/)).not.toBeInTheDocument();
    expect(screen.getByText(/click "Add Tunnel"/)).toBeInTheDocument();
    expect(screen.getByText(/click "Activate"/)).toBeInTheDocument();
  });

  it.each([
    ['Windows', UA.windows, /Windows/, /click "Add Tunnel"/],
    ['Mac', UA.mac, /Mac/, /choose "Manage tunnels"/],
    ['iPhone or iPad', UA.iphone, /iPhone or iPad/, /"Create from file or archive"/]
  ])("on the same %s it gives that app's own import steps", async (_name, ua, radio, step) => {
    setUserAgent(ua);
    stubApi();
    renderAdd();

    await createFor(radio);

    expect(await screen.findByText(step)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download the file' })).toBeInTheDocument();
  });

  it('on Linux it hides the commands behind "Show the steps for Linux" and offers the published app', async () => {
    setUserAgent(UA.linux);
    stubApi({
      manifest: {
        apps: [{ platform: 'linux', version: '1.2.3', file: 'neronet_1.2.3_amd64.deb', size_bytes: 1024, sha256: 'ab' }]
      }
    });
    renderAdd();

    await createFor(null);

    const summary = await screen.findByText('Show the steps for Linux');
    const details = summary.closest('details') as HTMLElement;
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('sudo wg-quick up neronet');
    expect(details).toHaveTextContent('/etc/wireguard/neronet.conf');
    expect(await screen.findByRole('link', { name: 'Download NeroNet for Linux 1.2.3' })).toHaveAttribute(
      'href',
      '/downloads/neronet_1.2.3_amd64.deb'
    );
  });
});

describe('AddDeviceRoute, who uses it', () => {
  it('chooses nothing for the person and creates nothing until they answer', async () => {
    setUserAgent(UA.iphone);
    const fetchMock = stubApi();
    renderAdd();
    const who = within(screen.getByRole('group', { name: 'Device users' }));
    for (const radio of who.getAllByRole('radio')) expect(radio).not.toBeChecked();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Create connection' }));
    expect(await alertWith(/Choose who uses the device/)).toBeInTheDocument();
    expect(writes(fetchMock)).toHaveLength(0);

    await user.click(who.getByRole('radio', { name: /^Shared/ }));
    expect(screen.queryByText('Choose who uses the device.')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create connection' }));
    await screen.findByRole('heading', { level: 2, name: /^Connect iPhone/ });
    expect(JSON.parse(String((writes(fetchMock)[0]?.[1] as RequestInit).body)).only_me).toBe(false);
  });

  it('keeps the answer of the access it replaces', async () => {
    setUserAgent(UA.iphone);
    stubApi();
    renderAdd('light', { name: 'Old phone', onlyMe: false });

    expect(screen.getByRole('radio', { name: /^Shared/ })).toBeChecked();
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Old phone');
  });
});

describe('AddDeviceRoute, a phone after the first connection', () => {
  it('shows how to let it connect by itself, on phones only', async () => {
    setUserAgent(UA.iphone);
    stubApi();
    const phone = renderAdd();
    await createFor(null);
    expect(
      await screen.findByLabelText(/Wi-Fi networks where it stays off/, { selector: 'input, textarea, select' })
    ).toBeInTheDocument();
    expect(screen.queryByText('Automatic connection')).toBeNull();
    phone.unmount();

    // From a computer the phone scans a code, which cannot say when to be on.
    setUserAgent(UA.windows);
    const computer = renderAdd();
    await createFor(/iPhone or iPad/);
    expect(await screen.findByText(/In WireGuard, tap the connection and then "Edit"/)).toBeInTheDocument();
    expect(screen.getByText(/open this page on the iPhone and create/)).toBeInTheDocument();
    computer.unmount();

    renderAdd();
    await createFor(/Mac/);
    await screen.findByRole('heading', { level: 2, name: 'Connect Mac' });
    expect(screen.queryByText('Automatic connection')).toBeNull();
  });

  it('gives an iPhone one profile with the Wi-Fi where it stays off, which no request learns', async () => {
    setUserAgent(UA.iphone);
    const fetchMock = stubApi();
    const files: Array<{ name: string; blob: Blob }> = [];
    let blob: Blob;
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: vi.fn((b: Blob) => ((blob = b), 'blob:x')), revokeObjectURL: vi.fn() })
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      files.push({ name: this.download, blob });
    });
    renderAdd();
    const user = await createFor(null);
    await user.type(
      await screen.findByLabelText(/Wi-Fi networks where it stays off/, { selector: 'input, textarea, select' }),
      'Casa Rossi{Enter}Casa Rossi 5G'
    );
    await user.click(screen.getByRole('button', { name: 'Download the file' }));

    expect(files.map((f) => [f.name, f.blob.type])).toEqual([
      ['anna-s-iphone.mobileconfig', 'application/x-apple-aspen-config']
    ]);
    const text = await readBlob(files[0]!.blob);
    expect(text).toContain('<string>Casa Rossi</string>\n<string>Casa Rossi 5G</string>');
    expect(text).toContain('Endpoint = gw.example.net:51820');
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('Casa Rossi');
  });
});

describe('AddDeviceRoute, waiting and connected', () => {
  it('waits for the device, then says it is connected and offers Done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setUserAgent(UA.android);
    stubApi();
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    renderAdd();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    await createFor(null, user);

    expect(await screen.findByText('Waiting for your device…')).toBeInTheDocument();
    expect(waitStatus()).toHaveAttribute('data-state', 'waiting');
    expect(screen.queryByRole('link', { name: 'Done' })).toBeNull();

    // While the one-time code is on screen, leaving the page asks first.
    const handler = add.mock.calls.find(([type]) => type === 'beforeunload')?.[1] as (e: Event) => void;
    const event = new Event('beforeunload', { cancelable: true });
    handler(event);
    expect(event.defaultPrevented).toBe(true);

    // The gateway reports the first handshake.
    api.nodes = [{ ...DEVICE_NODE, last_handshake_at: new Date().toISOString() }];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS + 500);
    });

    await waitFor(() => expect(waitStatus()).toHaveAttribute('data-state', 'connected'));
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(screen.getByText("anna's Android is now on your network.")).toBeInTheDocument();
    expect(screen.queryByText('Waiting for your device…')).toBeNull();
    expect(remove.mock.calls.some(([type, fn]) => type === 'beforeunload' && fn === handler)).toBe(true);

    await user.click(screen.getByRole('link', { name: 'Done' }));
    expect(await screen.findByText('My devices page')).toBeInTheDocument();
  });

  it('after about three minutes says so quietly, keeps waiting and keeps the way out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setUserAgent(UA.android);
    stubApi();
    renderAdd();

    await createFor(null, userEvent.setup({ advanceTimers: vi.advanceTimersByTime }));
    await screen.findByText('Waiting for your device…');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SLOW_AFTER_MS + 500);
    });

    expect(await screen.findByText(/If you can't, you can set it up/)).toBeInTheDocument();
    expect(waitStatus()).toHaveAttribute('data-state', 'slow');
    expect(screen.getByRole('link', { name: 'Later' })).toHaveAttribute('href', '/me');
  });

  it('keeps the trouble section closed, with the copy button and the blocked-network help inside it', async () => {
    setUserAgent(UA.windows);
    stubApi({
      registerBody: {
        ...DEVICE,
        strict_network: {
          url: 'wss://console.example.net',
          path_prefix: '0123456789abcdef',
          remote: 'gateway:51820',
          local_endpoint: '127.0.0.1:51820',
          mtu: 1380,
          persistent_keepalive: 20
        }
      }
    });
    const files: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      files.push(this.download);
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:config'), revokeObjectURL: vi.fn() }));
    const view = renderAdd();

    const user = await createFor(null);
    const summary = await screen.findByText('Troubleshooting');
    const trouble = summary.closest('details') as HTMLElement;
    expect(trouble).not.toHaveAttribute('open');
    const heading = within(trouble).getByRole('heading', { level: 3, name: 'HTTPS connection (port 443)' });
    expect(heading.closest('section')).toHaveTextContent('wstunnel client --tls-verify-certificate');

    await user.click(summary);
    await user.click(screen.getByRole('button', { name: 'Download the port 443 file' }));
    expect(files).toEqual(['anna-s-pc-443.conf']);
    await expectNoAxeViolations(view.container, 'light');
  });

  it('has no help for blocked networks when the installation does not offer it', async () => {
    setUserAgent(UA.windows);
    stubApi({ registerBody: { ...DEVICE, strict_network: null } });
    renderAdd();

    await createFor(null);
    await screen.findByText('Troubleshooting');

    expect(screen.queryByRole('heading', { name: /HTTPS connection \(port 443\)/ })).toBeNull();
  });
});

describe('AddDeviceRoute, sending all traffic through the network', () => {
  it('is not mentioned when the server offers no exit or no right to choose one', async () => {
    setUserAgent(UA.iphone);
    stubApi({ exits: NO_EXITS });
    const first = renderAdd();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create connection' })).toBeInTheDocument());
    expect(screen.queryByRole('switch')).toBeNull();
    first.unmount();

    stubApi({ exits: { ...EXITS, can_choose: false } });
    renderAdd();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('is one switch, off by default, with a one-line plain explanation', async () => {
    setUserAgent(UA.iphone);
    const fetchMock = stubApi({ exits: EXITS });
    renderAdd();

    const toggle = await screen.findByRole('switch', { name: 'All traffic through the network' });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAccessibleDescription(/also go through your organization's network/);
    await createFor(null);
    await screen.findByText('Waiting for your device…');
    expect(JSON.parse(String((writes(fetchMock)[0]?.[1] as RequestInit).body)).exit_node_id).toBeUndefined();
  });

  it('sends every packet through the exit when switched on, and says how to keep the local network', async () => {
    setUserAgent(UA.windows);
    const fetchMock = stubApi({
      exits: EXITS,
      registerBody: {
        ...DEVICE,
        allowed_ips: ['0.0.0.0/0', '::/0'],
        dns: ['100.100.100.100'],
        exit: { node_id: 'node-home', name: 'Home', kind: 'gateway' }
      }
    });
    const qrcode = (await import('qrcode')).default;
    renderAdd();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('switch', { name: 'All traffic through the network' }));
    expect(screen.getByText(/Whoever runs the network can see which sites/)).toBeInTheDocument();
    await createFor(/Android/, user);

    await screen.findByText("All of anna's Android's traffic goes through Home.");
    expect(screen.getByText(/leaves out private addresses|Exclude private IPs/)).toBeInTheDocument();
    const sent = JSON.parse(String((writes(fetchMock)[0]?.[1] as RequestInit).body));
    expect(sent.exit_node_id).toBe('node-home');
    expect(Object.keys(sent).sort()).toEqual(['exit_node_id', 'name', 'only_me', 'preshared_key', 'public_key']);
    const config = String(vi.mocked(qrcode.toDataURL).mock.calls.at(-1)?.[0]);
    expect(config).toContain('AllowedIPs = 0.0.0.0/0, ::/0');
    expect(config).toContain('DNS = 100.100.100.100, acme.example.com');
  });

  it('403 exit_not_permitted says only an administrator can do it', async () => {
    setUserAgent(UA.iphone);
    stubApi({
      exits: EXITS,
      registerStatus: 403,
      registerBody: { error: 'exit_not_permitted', code: 'exit_not_permitted' }
    });
    renderAdd();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'All traffic through the network' }));
    await createFor(null, user);
    expect(await alertWith(/create the connection without this option/)).toHaveFocus();
  });
});

describe('AddDeviceRoute, failures', () => {
  it('shows a plain message when keys cannot be made, and sends nothing', async () => {
    setUserAgent(UA.iphone);
    flags.noCrypto = true;
    const fetchMock = stubApi();
    renderAdd();

    await createFor(null);

    const alert = await alertWith(/This browser can't protect the connection/);
    expect(alert).toHaveFocus();
    expect(writes(fetchMock)).toHaveLength(0);
  });

  it('409 no_profile_gateway tells the person to ask an administrator and takes focus', async () => {
    setUserAgent(UA.iphone);
    stubApi({ registerStatus: 409, registerBody: { error: 'no gateway', code: 'no_profile_gateway' } });
    renderAdd();

    await createFor(null);

    const alert = await alertWith(/a gateway must be chosen in Settings: the always-on computer they go through/);
    expect(alert).toHaveFocus();
  });

  it('the server body for a missing gateway (error field only) still gets that message', async () => {
    setUserAgent(UA.iphone);
    stubApi({ registerStatus: 409, registerBody: { error: 'no_profile_gateway', message: 'none yet' } });
    renderAdd();

    await createFor(null);

    expect(
      await alertWith(/a gateway must be chosen in Settings: the always-on computer they go through/)
    ).toBeInTheDocument();
  });

  it('409 owner_has_blocked_device tells the person an administrator must unblock their device', async () => {
    setUserAgent(UA.iphone);
    stubApi({
      registerStatus: 409,
      registerBody: { error: 'owner_has_blocked_device', code: 'owner_has_blocked_device' }
    });
    renderAdd();

    await createFor(null);

    const alert = await alertWith(
      /You have a blocked device\. An administrator must unblock it before you can add another/
    );
    expect(alert).toHaveFocus();
  });

  it('a 409 with another reason is a generic retry, not "already in use"', async () => {
    setUserAgent(UA.iphone);
    stubApi({ registerStatus: 409, registerBody: { error: 'conflict', code: 'device_limit_reached' } });
    renderAdd();

    await createFor(null);

    expect(await alertWith(/Couldn't create the connection/)).toBeInTheDocument();
    expect(screen.queryByText(/already in use/)).toBeNull();
  });

  it('409 public_key_in_use says the access was already in use', async () => {
    setUserAgent(UA.iphone);
    stubApi({ registerStatus: 409, registerBody: { error: 'taken', code: 'public_key_in_use' } });
    renderAdd();

    await createFor(null);

    expect(await alertWith(/already in use/)).toBeInTheDocument();
  });

  it('400 marks the name field', async () => {
    setUserAgent(UA.iphone);
    stubApi({ registerStatus: 400, registerBody: { error: 'name' } });
    renderAdd();

    await createFor(null);

    const field = await screen.findByRole('textbox', { name: 'Name' });
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    expect(field).toHaveAccessibleDescription(/Enter a name of 1 to 64 characters\./);
  });

  it('any other failure says the access was not created', async () => {
    setUserAgent(UA.iphone);
    stubApi({ registerStatus: 500, registerBody: { error: 'boom' } });
    renderAdd();

    await createFor(null);

    expect(await alertWith(/Couldn't create the connection/)).toBeInTheDocument();
  });

  it('an empty name is refused without a request', async () => {
    setUserAgent(UA.iphone);
    const fetchMock = stubApi();
    renderAdd();
    const user = userEvent.setup();

    await user.clear(screen.getByRole('textbox', { name: 'Name' }));
    await createFor(null, user);

    expect(await screen.findByText('Enter a name of 1 to 64 characters.')).toBeInTheDocument();
    expect(writes(fetchMock)).toHaveLength(0);
  });
});

describe('AddDeviceRoute, accessibility', () => {
  it('step 1 is accessible in both themes', async () => {
    setUserAgent(UA.iphone);
    stubApi({ exits: EXITS });
    const light = renderAdd('light');
    await screen.findByRole('switch');
    await expectNoAxeViolations(light.container, 'light');
    light.unmount();

    const dark = renderAdd('dark');
    await screen.findByRole('switch');
    await expectNoAxeViolations(dark.container, 'dark');
    dark.unmount();
  });

  it('the result moves focus to its heading and is accessible with the QR code', async () => {
    setUserAgent(UA.windows);
    stubApi();
    const view = renderAdd('dark');

    await createFor(/Android/);

    const heading = await screen.findByRole('heading', { level: 2, name: 'Connect Android' });
    await waitFor(() => expect(heading).toHaveFocus());
    await expectNoAxeViolations(view.container, 'dark');
  });
});

/** The device as the device list reports it once its gateway has seen it. */
const DEVICE_NODE = { id: 'dev-1', name: 'Work phone', user_id: 'u1', device_kind: 'profile' };

// ADR 0036: a choice among access methods, only when there is more than one.
const M = (id: string) => ({ id, label: id });
const ALL_METHODS = [M('wireguard'), M('wireguard-wss'), M('amneziawg')];
const WSS = {
  url: 'wss://console.example.net',
  path_prefix: '0123456789abcdef',
  remote: 'gateway:51820',
  local_endpoint: '127.0.0.1:51820',
  mtu: 1380,
  persistent_keepalive: 20
};
const AWG_PARAMS = {
  jc: 7,
  jmin: 40,
  jmax: 90,
  s1: 21,
  s2: 22,
  s3: 23,
  s4: 24,
  h1: '100000-100999',
  h2: '200000-200999',
  h3: '300000-300999',
  h4: '400000-400999'
};

function registrations(fetchMock: ReturnType<typeof stubApi>) {
  return fetchMock.mock.calls
    .filter(([url, init]) => /\/devices\/profile$/.test(String(url)) && init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
}

describe('AddDeviceRoute, access methods', () => {
  it("shows no choice when the server offers only the normal way, or isn't responding", async () => {
    setUserAgent(UA.windows);
    stubApi({ methods: [M('wireguard')] });
    const view = renderAdd();
    await screen.findByRole('radio', { name: /Windows/ });
    expect(screen.queryByText('Connection protocol')).toBeNull();
    view.unmount();

    vi.unstubAllGlobals();
    stubApi({ methods: null });
    renderAdd();
    await screen.findByRole('radio', { name: /Windows/ });
    expect(screen.queryByText('Connection protocol')).toBeNull();
  });

  it('offers the three ways after the device, in words about the situation, with the protocol muted', async () => {
    setUserAgent(UA.windows);
    stubApi({ methods: ALL_METHODS });
    renderAdd();

    expect(await screen.findByText('Connection protocol')).toBeInTheDocument();
    const radios = screen.getAllByRole('radio', { name: /WireGuard|HTTPS|AmneziaWG/ });
    expect(radios.map((r) => r.getAttribute('value'))).toEqual(['wireguard', 'wireguard-wss', 'amneziawg']);
    expect(screen.getByRole('radio', { name: /^Standard \(WireGuard\)/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /HTTPS \(port 443\)/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Obfuscated \(AmneziaWG\)/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Fine almost everywhere/ })).toBeInTheDocument();
  });

  it('does not offer the port 443 way on a phone, which cannot run its program', async () => {
    setUserAgent(UA.iphone);
    stubApi({ methods: ALL_METHODS });
    renderAdd();

    await screen.findByText('Connection protocol');
    expect(screen.queryByRole('radio', { name: /HTTPS \(port 443\)/ })).toBeNull();
    expect(screen.getByRole('radio', { name: /Obfuscated \(AmneziaWG\)/ })).toBeInTheDocument();
  });

  it('sends the chosen method and builds the AmneziaWG profile and steps from the answer', async () => {
    setUserAgent(UA.android);
    const fetchMock = stubApi({
      methods: ALL_METHODS,
      registerBody: {
        ...DEVICE,
        access_method: 'amneziawg',
        amneziawg: { endpoint: 'gw.example.net:51821', params: AWG_PARAMS }
      }
    });
    const downloads: string[] = [];
    const texts: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: vi.fn((blob: Blob) => {
          const reader = new FileReader();
          reader.onload = () => texts.push(String(reader.result));
          reader.readAsText(blob);
          return 'blob:config';
        }),
        revokeObjectURL: vi.fn()
      })
    );
    renderAdd();

    await screen.findByText('Connection protocol');
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /Obfuscated \(AmneziaWG\)/ }));
    await user.click(screen.getByRole('radio', { name: /^Only me/ }));
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    expect(await screen.findByRole('heading', { level: 2, name: 'Connect Android' })).toBeInTheDocument();
    expect(registrations(fetchMock)[0]).toMatchObject({ access_method: 'amneziawg' });
    expect(screen.getByRole('link', { name: /Get AmneziaWG/ })).toHaveAttribute(
      'href',
      'https://play.google.com/store/apps/details?id=org.amnezia.awg'
    );
    expect(screen.getByText(/Open AmneziaWG, tap \+ and choose "Import from file or archive"/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Get WireGuard/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Download the file' }));
    expect(downloads).toContain('anna-s-android-awg.conf');
    await waitFor(() => expect(texts.length).toBe(1));
    expect(texts[0]).toContain('Jc = 7');
    expect(texts[0]).toContain('H4 = 400000-400999');
    expect(texts[0]).toContain('Endpoint = gw.example.net:51821');
  });

  it('makes the port 443 way the main steps, with its own file', async () => {
    setUserAgent(UA.windows);
    const fetchMock = stubApi({
      methods: ALL_METHODS,
      registerBody: { ...DEVICE, access_method: 'wireguard-wss', strict_network: WSS }
    });
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:config'), revokeObjectURL: vi.fn() }));
    renderAdd();

    await screen.findByText('Connection protocol');
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /HTTPS \(port 443\)/ }));
    await user.click(screen.getByRole('radio', { name: /^Only me/ }));
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    await screen.findByRole('heading', { level: 2, name: 'Connect Windows' });
    expect(registrations(fetchMock)[0]).toMatchObject({ access_method: 'wireguard-wss' });
    // The steps are in the main list, not behind 'Troubleshooting'.
    const trouble = screen.getByText('Troubleshooting').closest('details') as HTMLElement;
    expect(within(trouble).queryByRole('heading', { level: 3 })).toBeNull();
    // There is one file, and no button for it behind 'Troubleshooting'.
    expect(screen.queryByText(/second file/)).toBeNull();
    expect(within(trouble).queryByText(/download the file/)).toBeNull();
    expect(screen.getAllByText(/wstunnel client --tls-verify-certificate/).length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Download the port 443 file' }));
    expect(downloads).toEqual(['anna-s-pc-443.conf']);
  });

  it('409 method_not_available says the way is no longer available', async () => {
    setUserAgent(UA.windows);
    stubApi({
      methods: ALL_METHODS,
      registerStatus: 409,
      registerBody: { error: 'method_not_available', code: 'method_not_available' }
    });
    renderAdd();

    await screen.findByText('Connection protocol');
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /Obfuscated \(AmneziaWG\)/ }));
    await user.click(screen.getByRole('radio', { name: /^Only me/ }));
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    expect(await alertWith(/no longer available/)).toBeInTheDocument();
  });

  it('the choice is accessible in both themes', async () => {
    setUserAgent(UA.windows);
    stubApi({ methods: ALL_METHODS });
    const light = renderAdd('light');
    await screen.findByText('Connection protocol');
    await expectNoAxeViolations(light.container, 'light');
    light.unmount();
    const dark = renderAdd('dark');
    await screen.findByText('Connection protocol');
    await expectNoAxeViolations(dark.container, 'dark');
  });
});

// ADR 0036, vless-reality: the profile is a link, not a file.
const VLESS_LINK =
  'vless://6f0f2a6e-1c5b-4f43-9a52-0b3c1d2e4f60@gw.example.net:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.example.com&fp=chrome&pbk=PUBLICKEY&sid=0123456789abcdef&type=tcp#Work%20phone';
const VLESS_INFO = {
  link: VLESS_LINK,
  endpoint: 'gw.example.net:443',
  uuid: '6f0f2a6e-1c5b-4f43-9a52-0b3c1d2e4f60',
  server_name: 'www.example.com',
  public_key: 'PUBLICKEY',
  short_id: '0123456789abcdef',
  flow: 'xtls-rprx-vision',
  fingerprint: 'chrome'
};
const WITH_VLESS = [...ALL_METHODS, M('vless-reality')];

describe('AddDeviceRoute, VLESS + REALITY', () => {
  it('offers it in words about the situation, with the protocol muted', async () => {
    setUserAgent(UA.windows);
    stubApi({ methods: WITH_VLESS });
    renderAdd();

    await screen.findByText('Connection protocol');
    const radio = screen.getByRole('radio', { name: /Anti-censorship \(VLESS\)/ });
    expect(radio).toHaveAttribute('value', 'vless-reality');
    expect(radio).toHaveAccessibleName(/looks like ordinary web traffic/);
  });

  it('on the same phone: copies the link, names the app from its official page, offers no file', async () => {
    setUserAgent(UA.android);
    const fetchMock = stubApi({
      methods: WITH_VLESS,
      registerBody: { ...DEVICE, access_method: 'vless-reality', vless: VLESS_INFO }
    });
    renderAdd();

    await screen.findByText('Connection protocol');
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /Anti-censorship \(VLESS\)/ }));
    await user.click(screen.getByRole('radio', { name: /^Only me/ }));
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    expect(await screen.findByRole('heading', { level: 2, name: 'Connect Android' })).toBeInTheDocument();
    expect(registrations(fetchMock)[0]).toMatchObject({ access_method: 'vless-reality' });
    expect(screen.getByRole('link', { name: /Get v2rayNG/ })).toHaveAttribute(
      'href',
      'https://github.com/2dust/v2rayNG/releases'
    );
    expect(screen.queryByRole('link', { name: /Get WireGuard/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download the file' })).toBeNull();
    expect(screen.queryByRole('img', { name: /QR code/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    await expect(navigator.clipboard.readText()).resolves.toBe(VLESS_LINK);
    expect(screen.getByText(/add a profile from the clipboard/)).toBeInTheDocument();
  });

  it('adding a phone from a computer shows the link as a QR code', async () => {
    setUserAgent(UA.windows);
    stubApi({
      methods: WITH_VLESS,
      registerBody: { ...DEVICE, access_method: 'vless-reality', vless: VLESS_INFO }
    });
    renderAdd();

    await screen.findByText('Connection protocol');
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /iPhone or iPad/ }));
    await user.click(screen.getByRole('radio', { name: /Anti-censorship \(VLESS\)/ }));
    await user.click(screen.getByRole('radio', { name: /^Only me/ }));
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    expect(await screen.findByRole('img', { name: "QR code of the link for anna's iPhone" })).toBeInTheDocument();
    const qr = (await import('qrcode')).default as unknown as { toDataURL: ReturnType<typeof vi.fn> };
    expect(qr.toDataURL.mock.calls.some(([value]) => value === VLESS_LINK)).toBe(true);
    expect(screen.getByText('Scan the code with the app on your phone.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Get Streisand/ })).toHaveAttribute(
      'href',
      'https://apps.apple.com/app/streisand/id6450534064'
    );
  });

  it('an answer without a link is a failure, never a profile that would not connect', async () => {
    setUserAgent(UA.windows);
    stubApi({ methods: WITH_VLESS, registerBody: { ...DEVICE, access_method: 'vless-reality' } });
    renderAdd();

    await screen.findByText('Connection protocol');
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: /Anti-censorship \(VLESS\)/ }));
    await user.click(screen.getByRole('radio', { name: /^Only me/ }));
    await user.click(screen.getByRole('button', { name: 'Create connection' }));

    await waitFor(() => expect(screen.getAllByRole('alert').some((a) => a.textContent)).toBe(true));
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
  });
});

describe('AddDeviceRoute, making an access again', () => {
  const OLD = {
    replaces: 'old-1',
    name: 'Work phone',
    onlyMe: true,
    method: 'wireguard',
    dnsName: 'work-phone.acme.example.com'
  };
  // While the old one is there the server can only call the new one "2".
  const MADE = { ...DEVICE, name: 'Work phone 2', dns_name: 'work-phone-2.acme.example.com' };

  function stubReplace(removal: () => Response, overrides: Partial<Api> = {}) {
    const fetchMock = stubApi({ registerBody: MADE, ...overrides });
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'DELETE') return removal();
      if (init?.method === 'PUT') return json(200, { node: {} });
      if (String(input).endsWith('/action')) return json(200, { dns_name: OLD.dnsName });
      return usual(input, init);
    });
    return fetchMock;
  }
  const changes = (fetchMock: ReturnType<typeof stubApi>) =>
    fetchMock.mock.calls
      .filter(([, init]) => init?.method && init.method !== 'GET')
      .map(([url, init]) => `${init?.method} ${String(url).replace(/^.*\/api/, '')}`);

  async function createAgain() {
    renderAdd('light', OLD);
    await userEvent.click(screen.getByRole('radio', { name: /Windows/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
  }

  it('makes the new access first, then removes the old one and takes its names', async () => {
    setUserAgent(UA.windows);
    const fetchMock = stubReplace(() => json(200, { success: true }));
    renderAdd('light', OLD);
    expect(screen.getByText(/is removed only after you create the new one/)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Only me/ })).toBeChecked();
    expect(changes(fetchMock)).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    expect(await screen.findByText('Old connection of Work phone removed.')).toBeInTheDocument();
    expect(changes(fetchMock)).toEqual([
      'POST /devices/profile',
      'DELETE /nodes/old-1',
      'PUT /nodes/dev-1',
      'POST /nodes/dev-1/action'
    ]);
    const [, init] = writes(fetchMock)[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({ name: 'Work phone', only_me: true, replaces: 'old-1' });
    // The file the person takes carries the names the device ends up with.
    let saved: Blob | undefined;
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: (blob: Blob) => ((saved = blob), 'blob:x'),
      revokeObjectURL: () => {}
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await userEvent.click(screen.getByRole('button', { name: 'Download the file' }));
    const text = await readBlob(saved!);
    expect(text).toContain('work-phone.acme.example.com');
    expect(text).not.toContain('Work phone 2');
    expect(text).not.toContain('work-phone-2');
  });

  it('keeps the old access when the new one is not made', async () => {
    setUserAgent(UA.windows);
    const fetchMock = stubReplace(() => json(200, {}), {
      registerStatus: 409,
      registerBody: { code: 'no_profile_gateway', error: 'no_profile_gateway' }
    });
    await createAgain();
    await alertWith(/You can't add phones and computers yet/);
    expect(changes(fetchMock)).toEqual(['POST /devices/profile']);
  });

  it('says when the old access stays, and removes it on a second try', async () => {
    setUserAgent(UA.windows);
    let fail = true;
    const fetchMock = stubReplace(() => (fail ? json(500, { error: 'x' }) : json(404, { error: 'Node not found' })));
    await createAgain();
    const alert = await alertWith(/Couldn't remove/);
    // The new access is there all the same.
    expect(screen.getByRole('button', { name: 'Download the file' })).toBeInTheDocument();
    fail = false;
    await userEvent.click(within(alert).getByRole('button', { name: 'Try removing it again' }));
    expect(await screen.findByText('Old connection of Work phone removed.')).toBeInTheDocument();
    expect(changes(fetchMock).filter((c) => c.startsWith('DELETE'))).toHaveLength(2);
    expect(changes(fetchMock)).toContain('PUT /nodes/dev-1');
  });

  it('keeps the way of connecting and the exit of the old device', async () => {
    setUserAgent(UA.windows);
    const fetchMock = stubReplace(() => json(200, {}), {
      methods: [{ id: 'wireguard' }, { id: 'amneziawg' }],
      exits: EXITS,
      registerBody: {
        ...MADE,
        amneziawg: { endpoint: 'gw.example.net:51821', params: { Jc: 4, Jmin: 40, Jmax: 70, S1: 0, S2: 0 } }
      }
    });
    renderAdd('light', { ...OLD, method: 'amneziawg', exit: 'node-fr' });
    await screen.findByRole('radio', { name: /Obfuscated \(AmneziaWG\)/ });
    expect(screen.getByRole('radio', { name: /Obfuscated \(AmneziaWG\)/ })).toBeChecked();
    await screen.findByRole('switch');
    await userEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(writes(fetchMock).length).toBeGreaterThan(0));
    const [, init] = writes(fetchMock)[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({ access_method: 'amneziawg', exit_node_id: 'node-fr' });
  });
});
