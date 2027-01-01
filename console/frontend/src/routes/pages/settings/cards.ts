import type { ConsoleRole } from '../../../services/roles';
import { ALERTS_WHERE_PATH, ROUTES } from '../../paths';

/**
 * The settings as folders by purpose, in their order, and the entries of each. An entry is a page of its own
 * (`/settings/gateway`), which the search and every link to one use. The name of an entry and other words for it are
 * `cards.<id>` in command.json, the name of a folder is `folders.<id>` in settings.json.
 */
export const SETTINGS_FOLDERS = {
  joining: ['admission', 'signed'],
  ways: ['gateway', 'methods', 'order', 'quantum'],
  sites: ['filter', 'split', 'ending'],
  people: ['connection', 'own', 'programs'],
  server: ['alone', 'survival', 'level']
} as const;

export type SettingsFolder = keyof typeof SETTINGS_FOLDERS;
export type SettingsCard = (typeof SETTINGS_FOLDERS)[SettingsFolder][number];

export const FOLDERS = Object.keys(SETTINGS_FOLDERS) as SettingsFolder[];
const CARDS: readonly SettingsCard[] = FOLDERS.flatMap((folder) => [...SETTINGS_FOLDERS[folder]]);

export const isCard = (id: string | undefined): id is SettingsCard => (CARDS as readonly string[]).includes(id ?? '');
export const folderOf = (card: SettingsCard) =>
  FOLDERS.find((folder) => (SETTINGS_FOLDERS[folder] as readonly string[]).includes(card));

export const settingsPath = (card: SettingsCard): string => `${ROUTES.settings}/${card}`;

/** What people look for among the settings and find on another page. */
const ELSEWHERE = { alerts: ALERTS_WHERE_PATH, policy: ROUTES.acls } as const;

/** Where `/settings#<id>` led before every entry had a page of its own: bookmarks, and alerts sent long ago. */
export function movedPath(id: string): string | null {
  if (isCard(id)) return settingsPath(id);
  if (id === 'modules') return settingsPath('level');
  if (id === 'telegram' || id === 'watch') return ALERTS_WHERE_PATH;
  return ELSEWHERE[id as keyof typeof ELSEWHERE] ?? null;
}

export type Findable = SettingsCard | keyof typeof ELSEWHERE;
/** Everything the search offers under "Settings". */
export const FINDABLE: readonly (readonly [Findable, string])[] = [
  ...CARDS.map((card) => [card, settingsPath(card)] as const),
  ...(Object.keys(ELSEWHERE) as (keyof typeof ELSEWHERE)[]).map((id) => [id, ELSEWHERE[id]] as const)
];

/** The rest is there for whoever may open the page. */
export const mayHaveCard = (card: Findable, role: ConsoleRole | null): boolean =>
  role === 'super-admin' || (card !== 'connection' && card !== 'survival');
