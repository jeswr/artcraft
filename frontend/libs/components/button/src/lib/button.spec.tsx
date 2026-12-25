import { cleanup, render, screen } from '@testing-library/react';

import Button from './button';
import { GenerateIconButton } from './GenerateIconButton';

afterEach(cleanup);

describe('Button', () => {
  
  it('should render successfully', () => {
    const { baseElement } = render(<Button />);
    expect(baseElement).toBeTruthy();
  });

  // The round arrow used to be a button without a name.
  it('names the round generate button, with what it costs', () => {
    const { rerender } = render(<GenerateIconButton />);
    expect(screen.getByRole('button', { name: 'Generate' })).toBeTruthy();
    rerender(<GenerateIconButton credits={1} />);
    expect(screen.getByRole('button', { name: 'Generate, 1 credit' })).toBeTruthy();
    rerender(<GenerateIconButton credits={12} loading />);
    expect(screen.getByRole('button', { name: 'Generate, 12 credits' }).getAttribute('aria-busy')).toBe('true');
  });
});
