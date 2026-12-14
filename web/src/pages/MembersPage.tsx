import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, ApiError } from '../api/client';
import type { Member, Role, Workspace } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { TopBar } from '../components/TopBar';
import { ASSIGNABLE_ROLES, byRole, canManage, hasAtLeast, ROLE_INFO } from '../lib/roles';

/**
 * Who can open this workspace, and what each person may do.
 * Everyone in the workspace can see this list. Admins and owners can add
 * people, change roles and remove people with a LOWER role than their own.
 * Anyone except the owner can leave.
 */
export function MembersPage() {
  const { workspaceId = '' } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const base = `/workspaces/${workspaceId}`;

  const load = useCallback(async () => {
    const [w, m] = await Promise.all([
      api<{ workspace: Workspace }>(base),
      api<{ members: Member[] }>(`${base}/members`),
    ]);
    setWorkspace(w.workspace);
    setMembers(m.members);
  }, [base]);

  useEffect(() => {
    load().catch(() => navigate('/', { replace: true }));
  }, [load, navigate]);

  if (!workspace || !members || !user) return <div className="boot">Opening the member list…</div>;

  const myRole = workspace.role;
  // Only admins and owners manage people, and only roles lower than their own.
  const managesPeople = hasAtLeast(myRole, 'admin');
  const givable = managesPeople ? ASSIGNABLE_ROLES.filter((role) => canManage(myRole, role)) : [];
  const sorted = [...members].sort(byRole);

  function show(message: string) {
    setError(null);
    setNotice(message);
  }

  function fail(err: unknown) {
    setNotice(null);
    setError(err instanceof Error ? err.message : 'Something went wrong.');
  }

  async function changeRole(member: Member, role: Role) {
    setBusyId(member.userId);
    try {
      const res = await api<{ member: Member }>(`${base}/members/${member.userId}`, { method: 'PATCH', json: { role } });
      setMembers((list) => list?.map((m) => (m.userId === member.userId ? res.member : m)) ?? null);
      show(`${member.name} is now ${article(role)} ${ROLE_INFO[role].label.toLowerCase()}.`);
    } catch (err) {
      fail(err);
    } finally {
      setBusyId(null);
    }
  }

  async function remove(member: Member) {
    const leaving = member.userId === user?.id;
    setBusyId(member.userId);
    try {
      await api(`${base}/members/${member.userId}`, { method: 'DELETE' });
      if (leaving) {
        navigate('/', { replace: true });
        return;
      }
      setMembers((list) => list?.filter((m) => m.userId !== member.userId) ?? null);
      show(`${member.name} was removed from ${workspace?.name}.`);
    } catch (err) {
      fail(err);
    } finally {
      setBusyId(null);
      setConfirming(null);
    }
  }

  return (
    <>
      <TopBar>
        <Link to="/">Workspaces</Link>
        <span aria-hidden="true">/</span>
        <Link to={`/w/${workspace.id}`}>{workspace.name}</Link>
        <span aria-hidden="true">/</span>
        <strong>Members</strong>
      </TopBar>

      <main className="people">
        <header className="people__head rise">
          <p className="eyebrow">{workspace.name}</p>
          <h1>Members</h1>
          <p className="people__lead">
            The people who can open this workspace. Everyone here sees the same documents; each person's conversations
            stay private.
          </p>
        </header>

        {givable.length > 0 && (
          <AddMemberForm
            base={base}
            givable={givable}
            onAdded={(member) => {
              setMembers((list) => [...(list ?? []), member]);
              show(`${member.name} was added as ${article(member.role)} ${ROLE_INFO[member.role].label.toLowerCase()}.`);
            }}
          />
        )}

        <div className="people__status" aria-live="polite">
          {notice && <p className="people__notice">{notice}</p>}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>

        <section className="people__list rise" aria-label="People in this workspace">
          <h2>
            {members.length} {members.length === 1 ? 'person' : 'people'}
          </h2>
          <ul>
            {sorted.map((member) => {
              const me = member.userId === user.id;
              const manageable = !me && managesPeople && canManage(myRole, member.role);
              const busy = busyId === member.userId;
              return (
                <li key={member.userId} className={`person${me ? ' person--me' : ''}`}>
                  <span className={`person__avatar person__avatar--${member.role}`} aria-hidden="true">
                    {initials(member.name)}
                  </span>
                  <span className="person__who">
                    <span className="person__name">
                      {member.name}
                      {me && <span className="person__you">you</span>}
                    </span>
                    <span className="person__email">{member.email}</span>
                  </span>
                  <span className="person__since">Joined {joined(member.joinedAt)}</span>

                  <span className="person__role">
                    {manageable ? (
                      <select
                        className="person__select"
                        aria-label={`Role for ${member.name}`}
                        value={member.role}
                        disabled={busy}
                        onChange={(e) => void changeRole(member, e.target.value as Role)}
                      >
                        {givable.map((role) => (
                          <option key={role} value={role}>
                            {ROLE_INFO[role].label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className={`role role--${member.role}`}>{member.role}</span>
                    )}
                  </span>

                  <span className="person__actions">
                    {(manageable || (me && myRole !== 'owner')) &&
                      (confirming === member.userId ? (
                        <>
                          <button
                            type="button"
                            className="button button--small person__confirm"
                            disabled={busy}
                            onClick={() => void remove(member)}
                          >
                            {me ? 'Yes, leave' : 'Yes, remove'}
                          </button>
                          <button type="button" className="link" onClick={() => setConfirming(null)}>
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="button button--quiet button--small"
                          onClick={() => setConfirming(member.userId)}
                        >
                          {me ? 'Leave' : 'Remove'}
                        </button>
                      ))}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>

        <RolesTable myRole={myRole} />

        {myRole === 'owner' && (
          <DangerZone
            workspace={workspace}
            onDeleted={() =>
              navigate('/', { replace: true, state: { notice: `"${workspace.name}" was deleted.` } })
            }
          />
        )}
      </main>
    </>
  );
}

function AddMemberForm({
  base,
  givable,
  onAdded,
}: {
  base: string;
  givable: Role[];
  onAdded: (member: Member) => void;
}) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>(givable.includes('member') ? 'member' : givable[0]!);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ member: Member }>(`${base}/members`, { method: 'POST', json: { email, role } });
      onAdded(res.member);
      setEmail('');
    } catch (err) {
      if (err instanceof ApiError && err.details?.length) setError(err.details.map((d) => d.message).join(' '));
      else setError(err instanceof Error ? err.message : 'Could not add this person.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card people__add rise" onSubmit={submit}>
      <h2>Add a person</h2>
      <div className="people__add-row">
        <div className="field people__email">
          <label htmlFor="member-email">Email</label>
          <input
            id="member-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="name@company.com"
            autoComplete="off"
            required
          />
        </div>
        <div className="field people__pick">
          <label htmlFor="member-role">Role</label>
          <select id="member-role" value={role} onChange={(e) => setRole(e.target.value as Role)}>
            {givable.map((r) => (
              <option key={r} value={r}>
                {ROLE_INFO[r].label}: {ROLE_INFO[r].short}
              </option>
            ))}
          </select>
        </div>
        <button className="button button--primary people__submit" disabled={busy}>
          {busy ? 'Adding…' : 'Add'}
        </button>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : (
        <p className="people__hint">They need a DocQA account first. Email invitations come in a later phase.</p>
      )}
    </form>
  );
}

/**
 * Owner only. Deleting a workspace can't be undone, so the owner types its
 * name to confirm: a click alone is too easy to do by mistake. The API checks
 * the owner role again; this screen only decides what to show.
 */
function DangerZone({ workspace, onDeleted }: { workspace: Workspace; onDeleted: () => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matches = typed.trim() === workspace.name;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!matches) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/workspaces/${workspace.id}`, { method: 'DELETE' });
      onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the workspace.');
      setBusy(false);
    }
  }

  return (
    <section className="danger rise" aria-labelledby="danger-title">
      <h2 id="danger-title">Danger zone</h2>
      <form className="danger__box" onSubmit={submit}>
        <div className="danger__text">
          <h3>Delete this workspace</h3>
          <p>
            This deletes every document in <strong>{workspace.name}</strong>, the stored files and all members'
            conversations, for everyone. It can't be undone.
          </p>
        </div>
        <div className="field danger__confirm">
          <label htmlFor="confirm-name">
            Type <span className="danger__name">{workspace.name}</span> to confirm
          </label>
          <input
            id="confirm-name"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <button className="button danger__button" disabled={!matches || busy}>
          {busy ? 'Deleting…' : 'Delete workspace'}
        </button>
        {error && (
          <p className="form-error danger__error" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}

const ROWS: Array<{ role: Role; ask: boolean; add: boolean; remove: string; people: string }> = [
  { role: 'viewer', ask: true, add: false, remove: '–', people: '–' },
  { role: 'member', ask: true, add: true, remove: 'Their own', people: '–' },
  { role: 'admin', ask: true, add: true, remove: 'Any', people: 'Members and viewers' },
  { role: 'owner', ask: true, add: true, remove: 'Any', people: 'Everyone' },
];

function RolesTable({ myRole }: { myRole: Role }) {
  return (
    <section className="people__roles rise" aria-labelledby="roles-title">
      <h2 id="roles-title">What each role can do</h2>
      <div className="roles-wrap">
        <table className="roles-table">
          <thead>
            <tr>
              <th scope="col">Role</th>
              <th scope="col">Ask questions</th>
              <th scope="col">Add documents</th>
              <th scope="col">Delete documents</th>
              <th scope="col">Manage people</th>
            </tr>
          </thead>
          <tbody>
            {ROWS.map((row) => (
              <tr key={row.role} className={row.role === myRole ? 'roles-table__mine' : undefined}>
                <th scope="row">
                  {ROLE_INFO[row.role].label}
                  {row.role === myRole && <span className="person__you">you</span>}
                </th>
                <td>{yes(row.ask)}</td>
                <td>{yes(row.add)}</td>
                <td>{text(row.remove)}</td>
                <td>{text(row.people)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="people__hint">
        You can only add, change or remove people whose role is lower than yours. There is one owner per workspace.
      </p>
    </section>
  );
}

function yes(value: boolean) {
  return value ? <span className="tick">Yes</span> : <span className="muted">–</span>;
}

function text(value: string) {
  return value === '–' ? <span className="muted">–</span> : value;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '')).toUpperCase() || '?';
}

function joined(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function article(role: Role): string {
  return role === 'admin' || role === 'owner' ? 'an' : 'a';
}
