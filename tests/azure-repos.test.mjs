import assert from 'node:assert/strict';
import test from 'node:test';
import { AzureReposApi, AzureReposError, branchRef } from '../.mastra/azure-tests/api.js';
import { AzureReposVersionControl } from '../.mastra/azure-tests/version-control.js';
import { AzureReposIntegration, validWebhookAuthorization } from '../.mastra/azure-tests/integration.js';

const repoId = '11111111-1111-4111-8111-111111111111';
const projectId = '22222222-2222-4222-8222-222222222222';
const reviewerId = '33333333-3333-4333-8333-333333333333';
const eventId = '44444444-4444-4444-8444-444444444444';
const orgId = 'org_kepler';
const secret = 'test-webhook-secret-with-at-least-32-characters';
const config = { organizationUrl: 'https://dev.azure.com/example', project: 'Project Name', personalAccessToken: 'test-token-never-store', factoryOrgId: orgId, webhookSecret: secret };
const repository = { id: repoId, name: 'Code', defaultBranch: 'refs/heads/main', project: { id: projectId, name: config.project } };
const pullRequest = { pullRequestId: 7, title: 'Fix bug', status: 'active', creationDate: '2026-01-01T00:00:00Z', sourceRefName: 'refs/heads/fix', targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: 'a'.repeat(40) }, reviewers: [{ id: reviewerId, displayName: 'Reviewer', vote: 10 }] };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function setup(handler = () => json(repository)) {
  const requests = [];
  const api = new AzureReposApi({ ...config, fetchImpl: async (url, init) => { const request = { url: new URL(url), ...init, parsed: init.body ? JSON.parse(init.body) : undefined }; requests.push(request); return handler(request); } });
  const vc = new AzureReposVersionControl(api, orgId);
  const installations = new Map(), repositories = new Map(), connections = new Map(), links = new Map();
  const storage = {
    installations: { get: async a => installations.get(a.id)?.orgId === a.orgId ? installations.get(a.id) : null, upsert: async a => { const row = { ...a, id: 'installation', providerMetadata: a.providerMetadata }; installations.set(row.id, row); return row; } },
    repositories: { get: async a => repositories.get(a.id)?.orgId === a.orgId ? repositories.get(a.id) : null, upsert: async a => { const row = { ...a.input, orgId: a.orgId, id: 'repository' }; repositories.set(row.id, row); return row; } },
    connections: { list: async a => [...connections.values()].filter(c => c.orgId === a.orgId && c.factoryProjectId === a.factoryProjectId), create: async a => { const row = { ...a, id: 'connection' }; connections.set(row.id, row); return row; } },
    projectRepositories: { list: async () => [...links.values()], link: async a => { const row = { ...a, id: 'link', inEnvironment: true }; links.set(row.id, row); return row; }, listByExternalRepository: async () => [{ orgId, factoryProjectId: 'factory', projectRepository: { id: 'link', inEnvironment: true } }] },
  };
  vc.initialize({ storage });
  return { api, vc, requests, storage, async target() { await vc.registerInstallation({ orgId, userId: 'user', installation: { externalId: vc.installationExternalId } }); await vc.registerRepositories({ orgId, installationId: 'installation', repositories: [{ externalId: repoId, slug: 'untrusted', defaultBranch: 'untrusted' }] }); return vc.getRepositoryTarget({ orgId, repositoryId: 'repository' }); } };
}
test('rejects foreign hosts and credential-bearing organization URLs', () => {
  for (const organizationUrl of ['http://dev.azure.com/example','https://attacker.test/example','https://dev.azure.com@example.test/a','https://token@dev.azure.com/example','https://dev.azure.com/example/other','https://dev.azure.com/example?token=secret']) assert.throws(() => new AzureReposApi({ ...config, organizationUrl }), AzureReposError);
});
test('Git branch validation rejects malformed refs', () => {
  for (const value of ['../main','main..bad','main.lock','a//b','main\nother','a@{b','-bad:ref']) assert.throws(() => branchRef(value));
  assert.equal(branchRef('feature/fix'), 'refs/heads/feature/fix');
});
test('uses scoped Basic authentication and refuses redirects without exposing token', async () => {
  const { api, requests } = setup(() => new Response('', { status: 302, headers: { location: 'https://attacker.test' } }));
  await assert.rejects(api.repositories(), e => e.status === 302 && !e.message.includes(config.personalAccessToken));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].redirect, 'manual');
  assert.equal(requests[0].headers.Authorization, 'Basic ' + Buffer.from('kepler:' + config.personalAccessToken).toString('base64'));
  assert.equal(requests[0].url.pathname, '/example/Project%20Name/_apis/git/repositories');
});
test('registration uses canonical Azure metadata and never persists credentials', async () => {
  const s = setup(); const target = await s.target();
  assert.equal(target.sourceId, repoId);
  const registered = await s.storage.repositories.get({ orgId, id: 'repository' });
  assert.match(registered.slug, /^[\w.-]+(?:\/[\w.-]+)+$/);
  assert.ok(!JSON.stringify(registered).includes(config.personalAccessToken));
  assert.ok(!JSON.stringify(target).includes(config.personalAccessToken));
  const access = await s.vc.getRepositoryAccess({ orgId, repositoryId: 'repository' });
  assert.equal(access.authorization.token, config.personalAccessToken);
  assert.equal(new URL(access.cloneUrl).username, '');
  assert.equal(new URL(access.cloneUrl).password, '');
  assert.ok(!access.cloneUrl.includes(config.personalAccessToken));
  const before = s.requests.length;
  await assert.rejects(s.vc.getRepositoryAccess({ orgId: 'other-org', repositoryId: 'repository' }), e => e.status === 403);
  assert.equal(s.requests.length, before);
});
test('PR list preserves repository scope and advances raw-page cursor after filtering drafts', async () => {
  const s = setup(r => r.url.pathname.endsWith('/pullrequests') ? json({ value: Array.from({ length: 100 }, () => ({ ...pullRequest, isDraft: true })) }) : json(repository));
  const target = await s.target();
  const page = await s.vc.listPullRequests({ ...target, includeDrafts: false, cursor: '100' });
  assert.deepEqual(page.pullRequests, []); assert.equal(page.nextCursor, '200');
  assert.equal(s.requests.at(-1).url.searchParams.get('$skip'), '100');
  await assert.rejects(s.vc.listPullRequests({ ...target, cursor: '../x' }), AzureReposError);
  await assert.rejects(s.vc.getPullRequest({ ...target, sourceId: '../escape', pullRequestId: '7' }), AzureReposError);
});
test('create PR maps branch refs and native draft state', async () => {
  const s = setup(r => r.method === 'POST' ? json(pullRequest) : json(repository)); const target = await s.target();
  await s.vc.createPullRequest({ ...target, title: 'Fix', headBranch: 'fix', baseBranch: 'main', draft: true });
  assert.deepEqual(s.requests.at(-1).parsed, { title: 'Fix', description: '', sourceRefName: 'refs/heads/fix', targetRefName: 'refs/heads/main', isDraft: true });
});
test('merge guards source commit, preserves policy, and does not claim an asynchronous merge succeeded', async () => {
  const s = setup(r => r.url.pathname.includes('/pullrequests/') ? json(pullRequest) : json(repository)); const target = await s.target();
  const result = await s.vc.mergePullRequest({ ...target, pullRequestId: '7', method: 'squash' });
  assert.equal(result.merged, false);
  const payload = s.requests.at(-1).parsed;
  assert.deepEqual(payload.lastMergeSourceCommit, pullRequest.lastMergeSourceCommit);
  assert.equal(payload.completionOptions.bypassPolicy, false);
  assert.equal(payload.completionOptions.mergeStrategy, 'squash');
});
test('comments use a composite PR/thread/comment ID for later updates', async () => {
  const s = setup(r => r.method === 'POST' ? json({ id: 3, comments: [{ id: 1, content: 'Hello', commentType: 1 }] }) : r.method === 'PATCH' ? json({ id: 1, content: 'Edited' }) : json(repository)); const target = await s.target();
  const comment = await s.vc.createComment({ ...target, pullRequestId: '7', body: 'Hello' });
  assert.equal(comment.id, '7:3:1');
  await s.vc.updateComment({ ...target, commentId: comment.id, body: 'Edited' });
  assert.match(s.requests.at(-1).url.pathname, /pullrequests\/7\/threads\/3\/comments\/1$/);
});
test('inline comment refuses a stale head without writing', async () => {
  const s = setup(r => r.url.pathname.includes('/pullrequests/') ? json(pullRequest) : json(repository)); const target = await s.target();
  await assert.rejects(s.vc.createReviewComment({ ...target, pullRequestId: '7', path: 'app.ts', line: 1, side: 'right', commitId: 'b'.repeat(40), body: 'Fix this' }), e => e.status === 409);
  assert.equal(s.requests.filter(r => r.method === 'POST').length, 0);
});
test('shared-token review submissions fail explicitly; reviewer reads reflect Azure votes', async () => {
  const s = setup(r => r.url.pathname.includes('/pullrequests/') ? json(pullRequest) : json(repository)); const target = await s.target();
  assert.equal((await s.vc.listReviews({ ...target, pullRequestId: '7' })).reviews[0].state, 'approved');
  await assert.rejects(s.vc.createReview({ ...target, pullRequestId: '7', event: 'approve' }), e => e.status === 501);
});
function routeHarness({ currentOrg = orgId, admin = true, fetchImpl = async () => json(repository) } = {}) {
  const s = setup(); const settings = new Map(), pushes = [];
  const integration = new AzureReposIntegration({ ...config, fetchImpl });
  integration.initialize({ sourceControl: s.storage });
  const ctx = { baseUrl: 'http://localhost:4111', auth: { enabled: () => true, ensureUser: async () => null, tenant: () => currentOrg ? { orgId: currentOrg, userId: 'user' } : undefined, isOrganizationAdmin: async () => admin }, storage: { sourceControl: s.storage, projects: { create: async a => ({ id: 'new-factory', name: a.input.name }), list: async () => [{ id: 'factory', name: 'Factory' }], get: async a => a.orgId === orgId && a.id === 'factory' ? { id: 'factory' } : null }, generic: { settings: { get: async (_org, key) => settings.get(key), save: async (_org, key, value) => settings.set(key, value) } } }, hooks: { onRepositoryPush: event => pushes.push(event) } };
  const routes = integration.routes(ctx);
  return { pushes, async call(path, { method = 'GET', body, headers = {} } = {}) { const route = routes.find(r => r.path === path && r.method === method); assert.ok(route, path); const request = new Request('http://localhost:4111' + path, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }); return route.handler({ req: { raw: request, header: name => request.headers.get(name) ?? undefined }, json: (value, status = 200) => json(value, status) }); } };
}
test('setup endpoints deny unauthenticated, cross-org, and non-admin callers', async () => {
  let calls = 0;
  for (const options of [{ currentOrg: null }, { currentOrg: 'foreign' }, { admin: false }]) {
    const h = routeHarness({ ...options, fetchImpl: async () => { calls++; return json(repository); } });
    const response = await h.call('/web/azure-repos/repositories');
    assert.ok([401, 403].includes(response.status));
  }
  assert.equal(calls, 0);
});
test('link rejects cross-origin requests and is idempotent for repeated legitimate requests', async () => {
  const h = routeHarness(); const body = { factoryProjectId: 'factory', repositoryId: repoId };
  assert.equal((await h.call('/web/azure-repos/link', { method: 'POST', body, headers: { origin: 'https://evil.test', 'content-type': 'application/json' } })).status, 403);
  const options = { method: 'POST', body, headers: { origin: 'http://localhost:4111', 'content-type': 'application/json' } };
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await h.call('/web/azure-repos/link', options)).json(), { linked: true, projectRepositoryId: 'link', factoryProjectId: 'factory' });
});
test('webhooks verify credentials before reading repository data and deduplicate push delivery', async () => {
  let calls = 0;
  const h = routeHarness({ fetchImpl: async () => { calls++; return json(repository); } });
  const body = { id: eventId, eventType: 'git.push', resource: { repository, refUpdates: [{ name: 'refs/heads/main' }] } };
  const headers = { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from('kepler:' + secret).toString('base64') };
  assert.equal((await h.call('/auth/azure-repos/webhook', { method: 'POST', body, headers: { 'content-type': 'application/json' } })).status, 401);
  assert.equal(calls, 0);
  assert.equal(validWebhookAuthorization(headers.authorization, secret), true);
  assert.equal(validWebhookAuthorization(headers.authorization, 'wrong'), false);
  assert.equal((await h.call('/auth/azure-repos/webhook', { method: 'POST', body, headers })).status, 200);
  assert.equal((await (await h.call('/auth/azure-repos/webhook', { method: 'POST', body, headers })).json()).duplicate, true);
  assert.equal(h.pushes.length, 1);
});
test('webhooks reject malformed JSON, oversized payloads, and foreign project payloads', async () => {
  const h = routeHarness(); const headers = { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from('kepler:' + secret).toString('base64') };
  assert.equal((await h.call('/auth/azure-repos/webhook', { method: 'POST', body: '{bad', headers })).status, 400);
  assert.equal((await h.call('/auth/azure-repos/webhook', { method: 'POST', body: ' '.repeat(1_048_577), headers })).status, 413);
  const body = { id: eventId, eventType: 'git.push', resource: { repository: { ...repository, project: { id: reviewerId } }, refUpdates: [{ name: 'refs/heads/main' }] } };
  assert.equal((await h.call('/auth/azure-repos/webhook', { method: 'POST', body, headers })).status, 403);
  assert.equal(h.pushes.length, 0);
});

test('project boundary rejects a repository returned from a different Azure project', async () => {
  const s = setup(() => json({ ...repository, project: { id: reviewerId, name: 'Foreign' } }));
  await assert.rejects(s.api.repository(repoId), e => e.status === 403);
});
test('requesting an existing reviewer never resets their approval vote', async () => {
  const s = setup(r => r.url.pathname.includes('/pullrequests/') ? json(pullRequest) : json(repository)); const target = await s.target();
  await s.vc.requestReviewers({ ...target, pullRequestId: '7', users: [reviewerId] });
  assert.equal(s.requests.filter(r => r.method === 'PUT').length, 0);
});
test('Azure-only onboarding can create a Factory while linking a repository', async () => {
  const h = routeHarness();
  const response = await h.call('/web/azure-repos/link', { method: 'POST', body: { factoryName: 'Azure Factory', repositoryId: repoId }, headers: { origin: 'http://localhost:4111', 'content-type': 'application/json' } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).factoryProjectId, 'new-factory');
});
