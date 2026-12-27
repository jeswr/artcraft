import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Modal } from './modal';

describe('Modal', () => {
  it('renders the open dialog with its title and content', async () => {
    const { baseElement } = render(
      <Modal isOpen title="Gallery" onClose={vi.fn()}>
        Saved pictures
      </Modal>,
    );
    expect(baseElement).toBeTruthy();
    const dialog = await screen.findByRole('dialog', { name: 'Gallery' });
    expect(dialog.textContent).toContain('Saved pictures');
  });
});
