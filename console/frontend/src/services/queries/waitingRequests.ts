import { useOpenRequests } from './openRequests';
import { useServices } from './services';
import { useFileServers } from './spaces';

/** How many people wait for an answer on the page Services: an access, a space, or a new password for one. */
export function useWaitingRequests(decides: boolean, poll?: boolean): number {
  const { data: services = [] } = useServices(decides, poll);
  const { data: open = [] } = useOpenRequests(decides, poll);
  const { data: servers = [] } = useFileServers(decides, poll);
  // A role can change while the page is open, and what was read then stays in the cache.
  if (!decides) return 0;
  const spaces = servers.flatMap((server) => server.spaces);
  return (
    open.length +
    services.reduce((sum, service) => sum + (service.requests?.length ?? 0), 0) +
    spaces.filter((space) => space.status === 'waiting').length +
    spaces.filter((space) => space.password_asked_at).length
  );
}
