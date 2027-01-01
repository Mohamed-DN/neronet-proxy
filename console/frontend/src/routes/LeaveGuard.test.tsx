import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useNavigate } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';

import { renderUI } from '../test/harness';
import { atStake, letGo, Unsaved } from '../ui/Unsaved';
import { LeaveGuard } from './LeaveGuard';

function Form({ running = false }: { running?: boolean }) {
  const [value, setValue] = useState('');
  const [out, setOut] = useState(false);
  const navigate = useNavigate();
  return (
    <>
      <input aria-label="Name" value={value} onChange={(e) => setValue(e.target.value)} />
      <Unsaved when={value !== ''} what={running ? undefined : 'Name'} />
      <Link to="/other">Other</Link>
      <Link to="#below">Below</Link>
      <button onClick={() => navigate('/other')}>Go</button>
      <button onClick={() => setOut(true)}>End</button>
      {out && <Navigate to="/login" replace />}
    </>
  );
}

function open(running = false) {
  window.history.pushState(null, '', '/start');
  return renderUI(
    <BrowserRouter>
      <LeaveGuard>
        <Routes>
          <Route path="/start" element={<Link to="/form">To the form</Link>} />
          <Route path="/form" element={<Form running={running} />} />
          <Route path="*" element={<h1>Elsewhere</h1>} />
        </Routes>
      </LeaveGuard>
    </BrowserRouter>
  );
}

/** Whether the browser would ask when the tab closes. */
const closing = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

describe('leaving a page with a change that is not saved', () => {
  beforeEach(() => letGo());

  it('says what waits, asks before a link, stays on Cancel and goes on the other button', async () => {
    const user = userEvent.setup();
    open();
    await user.click(screen.getByText('To the form'));
    await user.type(screen.getByLabelText('Name'), 'x');
    expect(screen.getByText('Unsaved changes: Name')).toBeInTheDocument();
    expect(closing()).toBe(true);

    await user.click(screen.getByText('Other'));
    expect(await screen.findByRole('dialog', { name: 'Leave this page?' })).toHaveTextContent(
      "You'll lose your unsaved changes."
    );
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Name')).toHaveValue('x');

    await user.click(screen.getByText('Go'));
    await user.click(await screen.findByRole('button', { name: 'Leave the page' }));
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument();
    expect(atStake()).toBeNull();
    expect(closing()).toBe(false);
  });

  it('asks nothing for a value put back, or for a place on the same page', async () => {
    const user = userEvent.setup();
    open();
    await user.click(screen.getByText('To the form'));
    await user.type(screen.getByLabelText('Name'), 'x');
    await user.click(screen.getByText('Below'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.clear(screen.getByLabelText('Name'));
    expect(closing()).toBe(false);
    await user.click(screen.getByText('Other'));
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument();
  });

  it('asks before the way back of the browser, and keeps the address meanwhile', async () => {
    const user = userEvent.setup();
    open();
    await user.click(screen.getByText('To the form'));
    await user.type(screen.getByLabelText('Name'), 'x');
    act(() => window.history.back());
    await screen.findByRole('dialog', { name: 'Leave this page?' });
    await waitFor(() => expect(window.location.pathname).toBe('/form'));
    expect(screen.getByLabelText('Name')).toHaveValue('x');
    await user.click(screen.getByRole('button', { name: 'Leave the page' }));
    expect(await screen.findByText('To the form')).toBeInTheDocument();
  });

  it('says that work stops, and never holds back the end of the session', async () => {
    const user = userEvent.setup();
    open(true);
    await user.click(screen.getByText('To the form'));
    await user.type(screen.getByLabelText('Name'), 'x');
    await user.click(screen.getByText('Other'));
    expect(await screen.findByRole('dialog')).toHaveTextContent(
      'An operation is running. If you leave this page, it stops.'
    );
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByText('End'));
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument();
  });
});
