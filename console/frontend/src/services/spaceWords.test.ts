import { describe, expect, it } from 'vitest';

import { spaceSize } from './spaceWords';

describe('the size of a file space', () => {
  it('shows the number that was asked for, in GB', () => {
    expect(spaceSize('en', 20)).toBe('20 GB');
    expect(spaceSize('it', 2000)).toBe('2 TB');
  });
});
