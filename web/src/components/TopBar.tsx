import type { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthContext';

export function TopBar({ children, actions }: { children?: ReactNode; actions?: ReactNode }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  return (
    <header className="topbar">
      <Link to="/" className="brand">
        Doc<span>QA</span>
      </Link>
      <div className="topbar__crumbs">{children}</div>
      <div className="topbar__user">
        {actions}
        <span className="topbar__name">{user?.name}</span>
        <button
          className="button button--quiet"
          onClick={async () => {
            await logout();
            navigate('/login');
          }}
        >
          Log out
        </button>
      </div>
    </header>
  );
}
