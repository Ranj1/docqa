import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { ApiError } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { DemoCard } from '../components/DemoCard';

export function AuthPage() {
  const { user, loading, login, signup } = useAuth();
  const navigate = useNavigate();
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!loading && user) return <Navigate to="/" replace />;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'login') await login(email, password);
      else await signup(name, email, password);
      navigate('/');
    } catch (err) {
      if (err instanceof ApiError && err.details?.length) {
        setError(err.details.map((d) => d.message).join(' '));
      } else {
        setError(err instanceof Error ? err.message : 'Something went wrong.');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth">
      <section className="auth__intro" aria-hidden="false">
        <p className="eyebrow">DocQA · reading room</p>
        <h1 className="auth__title">
          Ask your documents.
          <br />
          <em>Check every answer.</em>
        </h1>
        <p className="auth__lead">
          Upload your team's PDFs and notes. Ask in plain words. Every answer points back to the page it came from.
        </p>
        <DemoCard />
      </section>

      <section className="auth__panel">
        <form className="card auth__form" onSubmit={submit}>
          <div className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={mode === 'login'} className="tab" onClick={() => setMode('login')}>
              Log in
            </button>
            <button type="button" role="tab" aria-selected={mode === 'signup'} className="tab" onClick={() => setMode('signup')}>
              Create account
            </button>
          </div>

          {mode === 'signup' && (
            <label className="field">
              <span>Name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required />
            </label>
          )}
          <label className="field">
            <span>Email</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required />
          </label>
          <div className="field">
            <label htmlFor="password">Password</label>
            <div className="field__control">
              <input
                id="password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                minLength={mode === 'signup' ? 8 : undefined}
                aria-describedby={mode === 'signup' ? 'password-hint' : undefined}
                required
              />
              <button
                type="button"
                className="field__reveal"
                aria-pressed={showPassword}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword((value) => !value)}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
            {mode === 'signup' && (
              <span id="password-hint" className={`field__hint${password.length >= 8 ? ' field__hint--ok' : ''}`}>
                {password.length >= 8 ? 'Long enough' : `At least 8 characters${password ? ` (${8 - password.length} more)` : ''}`}
              </span>
            )}
          </div>

          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}

          <button className="button button--primary" disabled={busy}>
            {busy ? 'One moment…' : mode === 'login' ? 'Log in' : 'Create account'}
          </button>
        </form>
      </section>
    </main>
  );
}
