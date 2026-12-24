import { cleanup, render, screen } from '@testing-library/react';

import CloseButton from './close-button';

afterEach(cleanup);

describe('CloseButton', () => {
  
  it('should render successfully', () => {
    const { baseElement } = render(<CloseButton />);
    expect(baseElement).toBeTruthy();
  });

  it('has a name, which a caller can make more exact', () => {
    const { rerender } = render(<CloseButton onClick={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    rerender(<CloseButton onClick={() => undefined} label="Close viewer" />);
    expect(screen.getByRole('button', { name: 'Close viewer' })).toBeTruthy();
  });
});
