import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { agreeing, wasDeclined, type AccessChange } from '../services/accessChange';
import { ApiError } from '../services/apiClient';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import { AccessChangeDialog } from './AccessChangeDialog';

const none = { services: [], rules: [], unseen: false };
const change = (mark: string, part: Partial<AccessChange> = {}): AccessChange => ({
  opens: { services: [{ id: 's', name: 'Photos' }], rules: [], unseen: true },
  closes: none,
  mark,
  ...part
});
const asks = (access: AccessChange) => new ApiError('x', 409, 'access_changes', { access });

describe('AccessChangeDialog', () => {
  it('shows what opens and closes, and sends the change again with the yes to exactly that', async () => {
    const { baseElement } = renderUI(<AccessChangeDialog />);
    const rule = { id: 'r1', description: 'SSH', action: 'ACCEPT' };
    const send = vi
      .fn()
      .mockRejectedValueOnce(asks(change('one')))
      // It changed while the person was reading.
      .mockRejectedValueOnce(asks(change('two', { opens: none, closes: { ...none, rules: [rule] } })))
      .mockResolvedValueOnce('done');
    let result: Promise<unknown>;
    act(() => void (result = agreeing(send)));
    expect(await screen.findByText('Photos')).toBeInTheDocument();
    expect(screen.getByText("Items you can't see")).toBeInTheDocument();
    expect(screen.queryByText('Access revoked')).not.toBeInTheDocument();
    await expectNoAxeViolations(baseElement);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('Rule: SSH')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await expect(result!).resolves.toBe('done');
    expect(send.mock.calls).toEqual([[undefined], [{ agreed: 'one' }], [{ agreed: 'two' }]]);
  });

  it('asks one thing at a time', async () => {
    renderUI(<AccessChangeDialog />);
    const sends = ['Photos', 'Music'].map((name) =>
      vi
        .fn()
        .mockRejectedValueOnce(asks(change(name, { opens: { ...none, services: [{ id: name, name }] } })))
        .mockResolvedValueOnce(name)
    );
    let both: Promise<unknown[]>;
    act(() => void (both = Promise.all(sends.map((send) => agreeing(send)))));
    for (const name of ['Photos', 'Music']) {
      expect(await screen.findByText(name)).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    }
    await expect(both!).resolves.toEqual(['Photos', 'Music']);
  });

  it('sends nothing more after a no, and lets every other refusal through', async () => {
    renderUI(<AccessChangeDialog />);
    const send = vi.fn().mockRejectedValue(asks(change('one')));
    let declined: Promise<boolean>;
    act(() => void (declined = agreeing(send).then(() => false, wasDeclined)));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await expect(declined!).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const other = new ApiError('x', 403, 'forbidden');
    await expect(agreeing(() => Promise.reject(other))).rejects.toBe(other);
  });
});
