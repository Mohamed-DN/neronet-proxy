/**
 * One address per page.
 *
 * The sidebar, the router and every in-console link read this map, so a page
 * cannot be reachable from the navigation under one address and from the router
 * under another. The keys are the identifiers the navigation and the `chrome`
 * translations already use.
 */

export const ROUTES = {
  overview: '/overview',
  /** What needs somebody now, and what did in the last days (ADR 0095). */
  alerts: '/alerts',
  topology: '/topology',
  subnets: '/subnets',
  nodes: '/nodes',
  onion: '/onion',
  peering: '/peering',
  cloudpc: '/cloudpc',
  risk: '/risk',
  acls: '/acls',
  /** What runs on the devices, and who may use it (ADR 0053). */
  services: '/services',
  /** People and devices under one name (ADR 0082). */
  groups: '/groups',
  /** Doors nobody has a reason to touch, and who touched one (ADR 0055). */
  decoys: '/decoys',
  /** What the server keeps, and for how long (ADR 0052). */
  privacy: '/privacy',
  audit: '/audit',
  users: '/users',
  settings: '/settings',
  nuke: '/nuke',
  /** How whoever is signed in comes in, for people who work in the console; the others have it on `/me`. */
  account: '/account',
  me: '/me',
  meAdd: '/me/add',
  /** NeroDrop (ADR 0033): send and receive end-to-end encrypted files. Every signed-in member. */
  drop: '/drop',
  glossary: '/help/glossary'
} as const;

export type RouteId = keyof typeof ROUTES;

/** Where alerts arrive: browsers, Telegram, and the device that watches the server from outside. */
export const ALERTS_WHERE_PATH = '/alerts/where';

/** The privacy page in the portal, for people who have no console: to read, not to change. */
export const PORTAL_PRIVACY_PATH = '/me/privacy';
/** The sheet for the family, to print (portal). */
export const PORTAL_SHEET_PATH = '/me/sheet';
export const LOGIN_PATH = '/login';
/**
 * Where an invitation link opens: `/invito#<token>`. Public, like the sign-in. The
 * token travels in the fragment, which the browser never sends to a server.
 */
export const INVITE_PATH = '/invito';
/**
 * Where a person approves the NeroNet app they installed (ADR 0040): `/collega`, optionally
 * with `?code=ABCD-EFGH`. Behind the sign-in, because approving is done as the signed-in person.
 */
export const APP_CONNECT_PATH = '/collega';
/** Where a link from NeroID arrives (ADR 0069): `/entra?a=me` or `/entra?a=dispositivo`. Public, like the sign-in. */
export const ENTER_PATH = '/entra';
export const DEFAULT_PATH = ROUTES.overview;

export function nodePath(id: string): string {
  return `${ROUTES.nodes}/${encodeURIComponent(id)}`;
}

/** The map with the way of one person to one service (ADR 0093). */
export const reachPath = (person: string, service: string): string =>
  `${ROUTES.topology}?${new URLSearchParams({ person, service })}`;

/**
 * Where to send an operator after they sign in.
 *
 * Kept in the query string rather than in storage: a sign-in that happened in
 * another tab must not decide where this one lands. Only a path on this origin
 * is accepted, so a crafted link cannot turn the sign-in form into an open
 * redirect.
 */
export const NEXT_PARAM = 'next';

export function safeNextPath(raw: string | null): string {
  if (!raw) return DEFAULT_PATH;
  if (!raw.startsWith('/') || raw.startsWith('//')) return DEFAULT_PATH;
  if (raw.startsWith(LOGIN_PATH)) return DEFAULT_PATH;
  return raw;
}
