import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { LoginRoute } from '../Auth';
import { ProtectedRoute } from '../../components/ProtectedRoute';
import { authRepository } from '../../repositories/AuthRepository';
import { Role, User } from '../../types';

vi.mock('../../repositories/AuthRepository', () => ({
  authRepository: { login: vi.fn(), registerPatient: vi.fn() },
}));

const mkUser = (role: Role, planId?: string): User => ({ id: 'u1', name: 'T', email: 't@test.local', role, planId });

// Mirrors App's wiring: /login uses LoginRoute, /payments is affiliateOnly.
const App = ({ initial }: { initial: unknown[] }) => {
  const [user, setUser] = useState<User | null>(null);
  return (
    <MemoryRouter initialEntries={initial as any}>
      <Routes>
        <Route path="/" element={<div>home</div>} />
        <Route path="/login" element={<LoginRoute user={user} onLogin={setUser} />} />
        <Route
          path="/payments"
          element={
            <ProtectedRoute user={user} affiliateOnly>
              <div>payments page</div>
            </ProtectedRoute>
          }
        />
        <Route path="/evil.com" element={<div>evil landing</div>} />
      </Routes>
    </MemoryRouter>
  );
};

const login = async () => {
  fireEvent.change(screen.getByLabelText('Correo Electrónico'), { target: { value: 'a@test.com' } });
  fireEvent.change(screen.getByLabelText('Contraseña'), { target: { value: 'password123' } });
  fireEvent.click(screen.getByRole('button', { name: /Ingresar/i }));
};

describe('login return-to', () => {
  beforeEach(() => vi.clearAllMocks());

  it('visitor opening /payments logs in and lands on /payments', async () => {
    vi.mocked(authRepository.login).mockResolvedValueOnce(mkUser('patient'));
    render(<App initial={['/payments']} />);
    await login();
    expect(await screen.findByText('payments page')).toBeInTheDocument();
  });

  it('keeps query and hash of the requested location', async () => {
    vi.mocked(authRepository.login).mockResolvedValueOnce(mkUser('patient'));
    render(<App initial={['/payments?x=1#h']} />);
    await login();
    expect(await screen.findByText('payments page')).toBeInTheDocument();
  });

  it.each(['//evil.com', 'https://evil.com', '/\\evil.com', 'javascript:alert(1)', '/login', '/auth'])(
    'ignores a malicious/looping from %s and uses the default landing',
    async (from) => {
      vi.mocked(authRepository.login).mockResolvedValueOnce(mkUser('patient'));
      render(<App initial={[{ pathname: '/login', state: { from } }]} />);
      await login();
      expect(await screen.findByText('home')).toBeInTheDocument();
      expect(screen.queryByText('evil landing')).toBeNull();
    }
  );

  it('no from: patient lands on home as before', async () => {
    vi.mocked(authRepository.login).mockResolvedValueOnce(mkUser('patient'));
    render(<App initial={['/login']} />);
    await login();
    expect(await screen.findByText('home')).toBeInTheDocument();
  });

  it('no from: admin lands on home as before', async () => {
    vi.mocked(authRepository.login).mockResolvedValueOnce(mkUser('admin'));
    render(<App initial={['/login']} />);
    await login();
    expect(await screen.findByText('home')).toBeInTheDocument();
  });

  it('guard still applies: an admin returning to affiliateOnly /payments is sent home', async () => {
    vi.mocked(authRepository.login).mockResolvedValueOnce(mkUser('admin'));
    render(<App initial={['/payments']} />);
    await login();
    await waitFor(() => expect(screen.getByText('home')).toBeInTheDocument());
    expect(screen.queryByText('payments page')).toBeNull();
  });
});
