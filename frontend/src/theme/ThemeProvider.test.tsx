import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import { ThemeProvider } from './ThemeProvider';

describe('ThemeProvider & ThemeToggle', () => {
  it('defaults to light mode and toggles to dark mode with persistence', async () => {
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ThemeToggle />
      </ThemeProvider>,
    );

    expect(document.documentElement.dataset.theme).toBe('light');
    const toggle = screen.getByRole('button', { name: /switch to dark mode/i });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');

    await user.click(toggle);

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(window.localStorage.getItem('dogear.app.theme')).toBe('dark');
    expect(
      screen.getByRole('button', { name: /switch to light mode/i }),
    ).toHaveAttribute('aria-pressed', 'true');
  });

  it('restores stored dark theme preference on mount', () => {
    window.localStorage.setItem('dogear.app.theme', 'dark');
    render(
      <ThemeProvider>
        <ThemeToggle />
      </ThemeProvider>,
    );

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(
      screen.getByRole('button', { name: /switch to light mode/i }),
    ).toHaveAttribute('aria-pressed', 'true');
  });
});
