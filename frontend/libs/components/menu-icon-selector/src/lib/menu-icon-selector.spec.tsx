import { cleanup, render, screen } from '@testing-library/react';

import MenuIconSelector from './menu-icon-selector';

afterEach(cleanup);

describe('MenuIconSelector', () => {
  
  it('should render successfully', () => {
    const { baseElement } = render(<MenuIconSelector />);
    expect(baseElement).toBeTruthy();
  });

  it('names every icon and says which page is open', () => {
    const items = [
      { id: 'home', label: 'Home', icon: <i /> },
      { id: 'image', label: 'Create Image', icon: <i /> },
    ];
    render(<MenuIconSelector menuItems={items as never} activeMenu="image" onMenuChange={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Home' }).getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('button', { name: 'Create Image' }).getAttribute('aria-current')).toBe('page');
  });
});
