import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api } from '../api/client';
import type { Workspace } from '../api/types';
import { ChatPanel, type Focus } from '../components/ChatPanel';
import { DocumentsPanel } from '../components/DocumentsPanel';
import { SourcesPanel } from '../components/SourcesPanel';
import { TopBar } from '../components/TopBar';

export function WorkspacePage() {
  const { workspaceId = '' } = useParams();
  const navigate = useNavigate();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [focus, setFocus] = useState<Focus>({ sources: [], cited: [], highlight: null });

  useEffect(() => {
    api<{ workspace: Workspace }>(`/workspaces/${workspaceId}`)
      .then((res) => setWorkspace(res.workspace))
      .catch(() => navigate('/', { replace: true }));
  }, [workspaceId, navigate]);

  const onFocus = useCallback((next: Focus) => setFocus(next), []);

  if (!workspace) return <div className="boot">Opening the workspace…</div>;

  return (
    <>
      <TopBar
        actions={
          <Link to={`/w/${workspace.id}/members`} className="topbar__members">
            <PeopleIcon />
            Members
            <span className="topbar__count">{workspace.memberCount}</span>
          </Link>
        }
      >
        <Link to="/">Workspaces</Link>
        <span aria-hidden="true">/</span>
        <strong>{workspace.name}</strong>
        <span className="role">{workspace.role}</span>
      </TopBar>
      <main className="room">
        <DocumentsPanel workspaceId={workspace.id} role={workspace.role} />
        <ChatPanel workspaceId={workspace.id} onFocus={onFocus} />
        <SourcesPanel sources={focus.sources} cited={focus.cited} highlight={focus.highlight} />
      </main>
    </>
  );
}

function PeopleIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <circle cx="6" cy="5.5" r="2.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M1.5 13.5c.6-2.4 2.3-3.6 4.5-3.6s3.9 1.2 4.5 3.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M10.5 3.3a2.4 2.4 0 0 1 0 4.5M12.2 9.9c1.2.5 2 1.7 2.3 3.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
