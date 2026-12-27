import { Component, createContext, type ReactNode } from 'react';
import { Outlet, useLocation, type Location, type RouteObject } from 'react-router';

/** What the page that stands in for a failed route was given to show. */
export const RouteErrorContext = createContext<unknown>(undefined);

interface Props {
  location: Location;
  fallback: ReactNode;
  children: ReactNode;
}

interface State {
  location: Location;
  failed: boolean;
  error?: unknown;
}

/** Shows the route's `errorElement` in place of a route that throws, until the person goes elsewhere. */
class Boundary extends Component<Props, State> {
  state: State = { location: this.props.location, failed: false };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { failed: true, error };
  }

  static getDerivedStateFromProps({ location }: Props, state: State): State | null {
    return location === state.location ? null : { location, failed: false };
  }

  render() {
    const { failed, error } = this.state;
    if (!failed) return this.props.children;
    return <RouteErrorContext.Provider value={error}>{this.props.fallback}</RouteErrorContext.Provider>;
  }
}

function RouteBoundary(props: Omit<Props, 'location'>) {
  return <Boundary location={useLocation()} {...props} />;
}

/** The same routes, each with its `errorElement` around it: `useRoutes` does not do that by itself. */
export function withBoundaries(routes: RouteObject[]): RouteObject[] {
  return routes.map(
    ({ errorElement, element, children, ...route }) =>
      ({
        ...route,
        element: errorElement ? (
          <RouteBoundary fallback={errorElement}>{element ?? <Outlet />}</RouteBoundary>
        ) : (
          element
        ),
        children: children && withBoundaries(children)
      }) as RouteObject
  );
}
