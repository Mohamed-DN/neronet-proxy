import { act, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  reportServerAnswered,
  reportSocketClosed,
  reportSocketOpen,
  reportTransportFailure,
  resetConnectionState
} from '../services/connection';
import { renderUI } from '../test/harness';
import ConnectionStatus from './ConnectionStatus';

describe('ConnectionStatus', () => {
  afterEach(() => act(() => resetConnectionState()));

  it('tells a server that fails from live updates that stopped, and from no answer', () => {
    renderUI(<ConnectionStatus />);
    act(() => {
      reportSocketOpen();
      reportServerAnswered(500);
    });
    expect(screen.getByText('Server error')).toBeInTheDocument();
    expect(screen.queryByText(/Live updates/)).toBeNull();

    act(() => {
      reportServerAnswered(200);
      reportSocketClosed(null);
    });
    expect(screen.getByText('Live updates interrupted')).toBeInTheDocument();

    act(() => reportTransportFailure('Failed to fetch'));
    expect(screen.getByText("The server isn't responding")).toBeInTheDocument();
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
  });
});
