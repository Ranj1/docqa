import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { api, bearer, createUser, resetDatabase } from './helpers.js';

beforeEach(resetDatabase);
afterAll(() => pool.end());

type User = Awaited<ReturnType<typeof createUser>>;

async function createWorkspace(owner: User, name = 'Finance team') {
  const res = await api().post('/api/v1/workspaces').set(bearer(owner.token)).send({ name }).expect(201);
  return res.body.workspace.id as string;
}

async function addMember(wid: string, actor: User, target: User, role: string) {
  return api().post(`/api/v1/workspaces/${wid}/members`).set(bearer(actor.token)).send({ email: target.email, role });
}

/** A workspace with one user in each role. */
async function teamWithEveryRole() {
  const [owner, admin, member, viewer] = await Promise.all([
    createUser('Owner'),
    createUser('Admin'),
    createUser('Member'),
    createUser('Viewer'),
  ]);
  const wid = await createWorkspace(owner);
  await addMember(wid, owner, admin, 'admin').then((r) => expect(r.status).toBe(201));
  await addMember(wid, owner, member, 'member').then((r) => expect(r.status).toBe(201));
  await addMember(wid, owner, viewer, 'viewer').then((r) => expect(r.status).toBe(201));
  return { wid, owner, admin, member, viewer };
}

describe('creating and listing workspaces', () => {
  it('makes the creator the owner', async () => {
    const owner = await createUser('Owner');
    const res = await api().post('/api/v1/workspaces').set(bearer(owner.token)).send({ name: '  Legal  ' }).expect(201);
    expect(res.body.workspace).toMatchObject({ name: 'Legal', role: 'owner', memberCount: 1 });

    const list = await api().get('/api/v1/workspaces').set(bearer(owner.token)).expect(200);
    expect(list.body.workspaces).toHaveLength(1);
    expect(list.body.workspaces[0]).toMatchObject({ name: 'Legal', role: 'owner' });
  });

  it('stops one user from creating two workspaces with the same name, ignoring case and spaces', async () => {
    const owner = await createUser('Owner');
    await createWorkspace(owner, 'Account team');

    const res = await api()
      .post('/api/v1/workspaces')
      .set(bearer(owner.token))
      .send({ name: '  ACCOUNT team ' })
      .expect(409);
    expect(res.body.error.message).toBe('You already have a workspace with this name.');

    const list = await api().get('/api/v1/workspaces').set(bearer(owner.token)).expect(200);
    expect(list.body.workspaces).toHaveLength(1);
  });

  it('lets different users use the same workspace name', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await createWorkspace(alice, 'Account team');
    await createWorkspace(bob, 'Account team');
  });

  it('lets only one of two identical create requests succeed', async () => {
    const owner = await createUser('Owner');
    const send = () => api().post('/api/v1/workspaces').set(bearer(owner.token)).send({ name: 'Account team' });
    const results = await Promise.all([send(), send()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('needs a logged-in user', async () => {
    await api().get('/api/v1/workspaces').expect(401);
  });

  it("never lists another user's workspaces", async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await createWorkspace(alice, 'Alice private');

    const list = await api().get('/api/v1/workspaces').set(bearer(bob.token)).expect(200);
    expect(list.body.workspaces).toEqual([]);
  });

  it('answers 404, not 403, to non-members, so they cannot tell the workspace exists', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    const wid = await createWorkspace(alice);

    await api().get(`/api/v1/workspaces/${wid}`).set(bearer(bob.token)).expect(404);
    await api().get(`/api/v1/workspaces/${wid}/members`).set(bearer(bob.token)).expect(404);
    await api().get('/api/v1/workspaces/not-a-uuid').set(bearer(alice.token)).expect(404);
  });
});

describe('adding members', () => {
  it('lets the owner add a registered user by email, in any letter case', async () => {
    const owner = await createUser('Owner');
    const friend = await createUser('Friend');
    const wid = await createWorkspace(owner);

    const res = await api()
      .post(`/api/v1/workspaces/${wid}/members`)
      .set(bearer(owner.token))
      .send({ email: friend.email.toUpperCase() })
      .expect(201);
    expect(res.body.member).toMatchObject({ userId: friend.id, role: 'member' });

    const list = await api().get('/api/v1/workspaces').set(bearer(friend.token)).expect(200);
    expect(list.body.workspaces[0]).toMatchObject({ id: wid, role: 'member', memberCount: 2 });
  });

  it('rejects duplicates, unknown emails and the owner role', async () => {
    const owner = await createUser('Owner');
    const friend = await createUser('Friend');
    const wid = await createWorkspace(owner);
    await addMember(wid, owner, friend, 'member');

    expect((await addMember(wid, owner, friend, 'viewer')).status).toBe(409);
    expect((await addMember(wid, owner, { ...friend, email: 'ghost@example.com' }, 'member')).status).toBe(404);
    expect((await addMember(wid, owner, friend, 'owner')).status).toBe(400);
  });

  it('lets an admin add members and viewers, but not other admins', async () => {
    const { wid, admin } = await teamWithEveryRole();
    const newcomer = await createUser('New');
    const another = await createUser('Another');

    expect((await addMember(wid, admin, newcomer, 'admin')).status).toBe(403);
    expect((await addMember(wid, admin, newcomer, 'member')).status).toBe(201);
    expect((await addMember(wid, admin, another, 'viewer')).status).toBe(201);
  });

  it('does not let members or viewers add anyone', async () => {
    const { wid, member, viewer } = await teamWithEveryRole();
    const newcomer = await createUser('New');

    expect((await addMember(wid, member, newcomer, 'viewer')).status).toBe(403);
    expect((await addMember(wid, viewer, newcomer, 'viewer')).status).toBe(403);
  });

  it('lets every member see the member list', async () => {
    const { wid, viewer } = await teamWithEveryRole();
    const res = await api().get(`/api/v1/workspaces/${wid}/members`).set(bearer(viewer.token)).expect(200);
    expect(res.body.members.map((m: { role: string }) => m.role)).toEqual(['owner', 'admin', 'member', 'viewer']);
  });
});

describe('changing roles', () => {
  const changeRole = (wid: string, actor: User, target: User, role: string) =>
    api().patch(`/api/v1/workspaces/${wid}/members/${target.id}`).set(bearer(actor.token)).send({ role });

  it('lets the owner promote and demote anyone below them', async () => {
    const { wid, owner, member, admin } = await teamWithEveryRole();
    const res = await changeRole(wid, owner, member, 'admin').expect(200);
    expect(res.body.member.role).toBe('admin');
    await changeRole(wid, owner, admin, 'viewer').expect(200);
  });

  it('lets an admin change members and viewers, but not other admins or the owner', async () => {
    const { wid, admin, member, viewer, owner } = await teamWithEveryRole();
    await changeRole(wid, admin, member, 'viewer').expect(200);
    await changeRole(wid, admin, viewer, 'member').expect(200);
    await changeRole(wid, admin, owner, 'viewer').expect(403);
    await changeRole(wid, admin, member, 'admin').expect(403);
  });

  it('does not let anyone change their own role', async () => {
    const { wid, admin } = await teamWithEveryRole();
    await changeRole(wid, admin, admin, 'member').expect(403);
  });
});

describe('removing members and leaving', () => {
  const remove = (wid: string, actor: User, target: User) =>
    api().delete(`/api/v1/workspaces/${wid}/members/${target.id}`).set(bearer(actor.token));

  it('lets an admin remove a member, after which the member loses access', async () => {
    const { wid, admin, member } = await teamWithEveryRole();
    await remove(wid, admin, member).expect(204);
    await api().get(`/api/v1/workspaces/${wid}`).set(bearer(member.token)).expect(404);
  });

  it('does not let an admin remove the owner or another admin', async () => {
    const { wid, owner, admin } = await teamWithEveryRole();
    const admin2 = await createUser('Admin2');
    await addMember(wid, owner, admin2, 'admin');

    await remove(wid, admin, owner).expect(403);
    await remove(wid, admin, admin2).expect(403);
  });

  it('does not let a viewer remove others', async () => {
    const { wid, viewer, member } = await teamWithEveryRole();
    await remove(wid, viewer, member).expect(403);
  });

  it('lets anyone except the owner leave', async () => {
    const { wid, owner, viewer } = await teamWithEveryRole();
    await remove(wid, viewer, viewer).expect(204);
    const res = await remove(wid, owner, owner).expect(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });
});
