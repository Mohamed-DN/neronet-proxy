import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { ChoicesHint, Hint } from './Hint';
import { FormField } from './FormField';
import { Input } from './Input';
import { expectAccessibleInBothThemes, renderUI } from '../test/harness';

const TEXT = 'A device in use never expires.';
const sample = (
  <div>
    <p>Elsewhere</p>
    <Hint about="Expiry">{TEXT}</Hint>
  </div>
);
const button = () => screen.getByRole('button', { name: 'Explanation: Expiry' });
const bubble = () => screen.queryByRole('tooltip');

/** What a finger sends: no hover, and a click at the end. */
const tap = (element: HTMLElement) => {
  fireEvent.pointerDown(element, { pointerType: 'touch' });
  fireEvent.pointerUp(element, { pointerType: 'touch' });
  fireEvent.click(element, { detail: 1 });
};

describe('Hint', () => {
  it('shows nothing until asked, and tells a screen reader at once', () => {
    renderUI(sample);
    expect(bubble()).toBeNull();
    expect(screen.getByText(TEXT)).not.toBeVisible();
    expect(button()).toHaveAccessibleDescription(TEXT);
  });

  it('opens under the mouse', async () => {
    renderUI(sample);
    await userEvent.hover(button());
    expect(await screen.findByRole('tooltip')).toHaveTextContent(TEXT);
  });

  it('opens on keyboard focus and closes with Escape', async () => {
    const user = userEvent.setup();
    renderUI(sample);
    await user.tab();
    expect(button()).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(bubble()).toBeNull());
    expect(button()).toHaveFocus();
  });

  it('opens at a tap, closes at the next one or at one elsewhere', async () => {
    renderUI(sample);
    tap(button());
    expect(await screen.findByRole('tooltip')).toBeInTheDocument();
    tap(button());
    await waitFor(() => expect(bubble()).toBeNull());
    tap(button());
    expect(await screen.findByRole('tooltip')).toBeInTheDocument();
    // Radix starts to listen outside one tick after it opened.
    await new Promise((done) => setTimeout(done, 10));
    tap(screen.getByText('Elsewhere'));
    await waitFor(() => expect(bubble()).toBeNull());
  });

  it('never sends the form it stands in, and describes the field beside it', async () => {
    let sent = 0;
    renderUI(
      <form onSubmit={() => (sent += 1)}>
        <FormField label="Address" hint="Inside the network." note="Ends with a number.">
          <Input />
        </FormField>
      </form>
    );
    tap(screen.getByRole('button', { name: 'Explanation: Address' }));
    expect(sent).toBe(0);
    expect(screen.getByRole('textbox', { name: 'Address' })).toHaveAccessibleDescription(/Inside the network\./);
    expect(screen.getByRole('textbox', { name: 'Address' })).toHaveAccessibleDescription(/Ends with a number\./);
    expect(screen.getByText('Ends with a number.')).toBeVisible();
  });

  it('has no axe violations, alone and for a group of choices', async () => {
    await expectAccessibleInBothThemes(sample);
    await expectAccessibleInBothThemes(
      <ChoicesHint about="Who uses it" choices={[{ title: 'Only me', body: 'Names opened to you work here.' }]} />
    );
  });
});
