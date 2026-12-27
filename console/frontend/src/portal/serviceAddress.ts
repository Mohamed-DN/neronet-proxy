import type { MyService } from '../services/queries/services';
import type { Platform } from './platform';

/** Where neronet-desk shows a screen in the browser. Another port is a remote desktop program of another kind. */
export const SCREEN_PORT = 7610;

type Granted = Pick<Extract<MyService, { granted: true }>, 'kind' | 'host' | 'port' | 'folder' | 'at_home'>;

/** The page a service opens in the browser, or null when it is not a page. */
export function pageOf({ kind, host, port, at_home: atHome }: Granted): string | null {
  if (kind === 'web') return `http://${host}${port === 80 ? '' : `:${port}`}/`;
  if (kind === 'web_secure') return `https://${host}${port === 443 ? '' : `:${port}`}/`;
  if (kind === 'desktop' && port === SCREEN_PORT && !atHome) return `http://${host}:${port}/`;
  return null;
}

/** A shared folder, in the form a computer takes; `folder` has its parts between slashes, or is empty for the server. */
export function shareAddress(host: string, folder: string, platform: Platform | null): string {
  const parts = folder ? folder.split('/') : [];
  if (platform === 'windows') return `\\\\${[host, ...parts].join('\\')}`;
  return `smb://${[host, ...parts.map(encodeURIComponent)].join('/')}`;
}

/** What to type into the program that opens a service, in the form this kind of computer takes. */
export function addressOf({ kind, host, port, folder }: Granted, platform: Platform | null): string {
  if (kind === 'files_smb' && port === 445) return shareAddress(host, folder ?? '', platform);
  if (kind === 'ssh' && port === 22) return host;
  if (kind === 'desktop' && port === 3389) return host;
  return `${host}:${port}`;
}
