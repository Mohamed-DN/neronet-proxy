import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Trash2 } from 'lucide-react';

import { Button } from './Button';
import { IconButton } from './IconButton';
import { expectAccessibleInBothThemes, renderUI } from '../test/harness';

describe('Button', () => {
  it('keeps an icon passed in the children on one line with the label', () => {
    renderUI(
      <Button>
        <Trash2 data-testid="own-icon" className="h-4 w-4" />
        Request erasure
      </Button>
    );
    const wrapper = screen.getByTestId('own-icon').parentElement as HTMLElement;
    expect(wrapper).toHaveClass('inline-flex', 'items-center');
    expect(wrapper).toHaveTextContent('Request erasure');
  });

  it.each(['primary', 'danger'] as const)(
    'preserves the %s foreground while applying a semantic text size',
    (variant) => {
      renderUI(
        <Button variant={variant} size="sm">
          Readable action
        </Button>
      );
      const button = screen.getByRole('button', { name: 'Readable action' });
      expect(button).toHaveClass(`text-${variant === 'primary' ? 'accent' : 'danger'}-contrast`);
      expect(button).toHaveClass('text-caption');
    }
  );

  it('is reachable and activated from the keyboard alone', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    renderUI(<Button onClick={onClick}>Revoke node</Button>);

    await user.tab();
    expect(screen.getByRole('button', { name: 'Revoke node' })).toHaveFocus();

    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('reports the busy state and refuses activation while loading', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    renderUI(
      <Button loading loadingLabel="Revoking" onClick={onClick}>
        Revoke node
      </Button>
    );

    const button = screen.getByRole('button', { name: /revoke node/i });
    expect(button).toHaveAttribute('aria-busy', 'true');
    // aria-disabled, not disabled: a disabled button drops focus, and a
    // keyboard user who pressed it would lose their place.
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Revoking');

    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('keeps keyboard focus while it turns busy and does not submit its form', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    const { rerender } = renderUI(
      <form onSubmit={onSubmit}>
        <Button type="submit">Save</Button>
      </form>
    );
    const button = screen.getByRole('button', { name: 'Save' });
    await user.tab();
    expect(button).toHaveFocus();

    rerender(
      <form onSubmit={onSubmit}>
        <Button type="submit" loading>
          Save
        </Button>
      </form>
    );
    expect(screen.getByRole('button', { name: /save/i })).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('size lg is a comfortable touch target', () => {
    renderUI(<Button size="lg">Create the code</Button>);
    expect(screen.getByRole('button', { name: 'Create the code' })).toHaveClass('h-12');
  });

  it('defaults to type button so it cannot submit a form by accident', () => {
    renderUI(<Button>Close</Button>);
    expect(screen.getByRole('button', { name: 'Close' })).toHaveAttribute('type', 'button');
  });

  it('has no axe violations in either theme', async () => {
    await expectAccessibleInBothThemes(
      <div>
        <Button variant="primary">Primary</Button>
        <Button variant="secondary">Secondary</Button>
        <Button variant="danger">Danger</Button>
        <Button variant="ghost" disabled>
          Disabled
        </Button>
      </div>
    );
  });
});

describe('IconButton', () => {
  it('takes its accessible name from the label, not from a title attribute', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    renderUI(<IconButton icon={Trash2} label="Delete the access rule" onClick={onClick} />);

    const button = screen.getByRole('button', { name: 'Delete the access rule' });
    await user.tab();
    expect(button).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('has no axe violations in either theme', async () => {
    await expectAccessibleInBothThemes(<IconButton icon={Trash2} label="Delete" />);
  });
});
