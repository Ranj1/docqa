import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { api, ApiError } from '../api/client';
import type { Workspace } from '../api/types';
import { TopBar } from '../components/TopBar';

export function WorkspacesPage() {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();
  const location = useLocation();
  // A message passed by the page we came from, e.g. after deleting a workspace.
  const [notice] = useState<string | null>(
    () => (location.state as { notice?: string } | null)?.notice ?? null,
  );

  useEffect(() => {
    // Shown once: clear it so a reload doesn't show it again.
    if (location.state) navigate(location.pathname, { replace: true, state: null });
  }, [location, navigate]);

  useEffect(() => {
    api<{ workspaces: Workspace[] }>('/workspaces')
      .then((res) => setWorkspaces(res.workspaces))
      .catch((err: Error) => setError(err.message));
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      const { workspace } = await api<{ workspace: Workspace }>('/workspaces', { method: 'POST', json: { name } });
      // You create a workspace to use it, so open it straight away.
      navigate(`/w/${workspace.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the workspace.');
    }
  }

  return (
    <>
      <TopBar />
      <main className="shelf">
        <header className="shelf__head">
          <p className="eyebrow">Your workspaces</p>
          <h1>Pick a collection to read from.</h1>
        </header>

        {notice && (
          <p className="shelf__notice" role="status">
            {notice}
          </p>
        )}
        {workspaces === null && !error && <p className="muted">Loading…</p>}

        <ol className="shelf__grid">
          {workspaces?.map((workspace, index) => (
            <li key={workspace.id} style={{ animationDelay: `${index * 60}ms` }} className="rise">
              <Link to={`/w/${workspace.id}`} className="volume">
                <span className="volume__no">{String(index + 1).padStart(2, '0')}</span>
                <span className="volume__name">{workspace.name}</span>
                <span className="volume__meta">
                  {workspace.role} · {workspace.memberCount} {workspace.memberCount === 1 ? 'member' : 'members'}
                </span>
              </Link>
            </li>
          ))}
          <li className="rise" style={{ animationDelay: `${(workspaces?.length ?? 0) * 60}ms` }}>
            <form className="volume volume--new" onSubmit={create}>
              <span className="volume__no">+</span>
              <label className="sr-only" htmlFor="new-workspace">
                New workspace name
              </label>
              <input
                id="new-workspace"
                className="volume__input"
                placeholder="New workspace…"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={100}
                required
              />
              <button className="button button--primary button--small">Create</button>
            </form>
          </li>
        </ol>

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </main>
    </>
  );
}
