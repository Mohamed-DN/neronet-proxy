import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { renderUI } from '../../test/harness';
import { PolicyTestFailures } from './PolicyTestsCard';

describe('PolicyTestFailures', () => {
  it('says that there is a test nobody here may see, rather than an empty list', () => {
    renderUI(<PolicyTestFailures failures={[]} />);
    expect(screen.getByRole('alert')).toHaveTextContent("A test you can't see here would fail. Ask an owner.");
  });
});
