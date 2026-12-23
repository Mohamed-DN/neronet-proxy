/**
 * This browser's side of the alerts (ADR 0056): the subscription it holds with the push service of its maker. What
 * arrives is shown by public/sw.js, also while no page is open.
 */

/** What this browser can do: 'install' is an iPhone or iPad, which allows alerts only to a page on the Home Screen. */
export type AlertSupport = 'ready' | 'install' | 'blocked' | 'unsupported';

const isAppleMobile = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const registration = async () =>
  'serviceWorker' in navigator ? ((await navigator.serviceWorker.getRegistration()) ?? null) : null;

export async function alertSupport(): Promise<AlertSupport> {
  if (!('PushManager' in window) || !('Notification' in window)) return isAppleMobile() ? 'install' : 'unsupported';
  // Without HTTPS that the browser trusts there is no worker, and nothing that could show an alert.
  if (!(await registration())) return 'unsupported';
  return Notification.permission === 'denied' ? 'blocked' : 'ready';
}

/** The name an administrator tells their browsers apart by. */
export function browserLabel(agent = navigator.userAgent): string {
  const find = (names: Array<[RegExp, string]>) => names.find(([pattern]) => pattern.test(agent))?.[1];
  const browser =
    find([
      [/Edg(e|A|iOS)?\//, 'Edge'],
      [/OPR\/|Opera/, 'Opera'],
      [/Firefox\/|FxiOS\//, 'Firefox'],
      [/Chrome\/|CriOS\//, 'Chrome'],
      [/Safari\//, 'Safari']
    ]) ?? 'Browser';
  const system = find([
    [/iPhone|iPod/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android'],
    [/Windows/, 'Windows'],
    [/Mac OS X|Macintosh/, 'Mac'],
    [/CrOS/, 'ChromeOS'],
    [/Linux/, 'Linux']
  ]);
  return system ? `${browser} (${system})` : browser;
}

const fromBase64Url = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function hashOf(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** What the server knows this browser by, or null when it is not subscribed. */
export async function currentAlertHash(): Promise<string | null> {
  const subscription = await (await registration())?.pushManager?.getSubscription();
  return subscription ? hashOf(subscription.endpoint) : null;
}

/** Asks the person, in the browser's own words, and subscribes. Throws when they say no. */
export async function subscribeBrowser(publicKey: string): Promise<PushSubscriptionJSON> {
  const manager = (await registration())?.pushManager;
  if (!manager) throw new Error('no service worker');
  const applicationServerKey = fromBase64Url(publicKey);
  // One left from a server that had another identity, for example before a restore, cannot be used by this one.
  await (await manager.getSubscription())?.unsubscribe();
  return (await manager.subscribe({ userVisibleOnly: true, applicationServerKey })).toJSON();
}

/**
 * Ends this browser's subscription. The server learns it from the push service at the next alert, so this also works
 * after signing out, when it can no longer be told.
 */
export async function unsubscribeBrowser(): Promise<void> {
  try {
    await (await (await registration())?.pushManager?.getSubscription())?.unsubscribe();
  } catch {
    // Nothing the person could do about it, and signing out must not wait for it.
  }
}
