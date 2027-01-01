import { createContext } from 'react';
import type { RouteObject } from 'react-router';

/** The routes on screen, for whoever needs to know which of them the address matches. */
export const RouteTableContext = createContext<RouteObject[]>([]);
