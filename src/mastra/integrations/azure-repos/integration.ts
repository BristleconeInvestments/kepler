import { timingSafeEqual } from 'node:crypto';
import { registerApiRoute } from '@mastra/core/server';
import type { FactoryIntegration, IntegrationContext } from '@mastra/factory/integrations/base';
import { loose } from '@mastra/factory/routes/route';
import { z } from 'zod';
import { AzureReposApi, AzureReposError, uuid } from './api.js';
import type { AzureReposConfig, AzurePullRequest } from './api.js';
import { AzureReposVersionControl } from './version-control.js';
import { azureReposSetupPage } from './setup-page.js';

const linkSchema = z.union([
  z.object({ factoryProjectId: z.string().min(1).max(200), repositoryId: z.string().uuid() }).strict(),
  z.object({ factoryName: z.string().trim().min(1).max(100), repositoryId: z.string().uuid() }).strict(),
]);
const eventSchema = z.object({ id: z.string().uuid(), eventType: z.enum(['git.push', 'git.pullrequest.created', 'git.pullrequest.updated', 'git.pullrequest.merged']), resource: z.object({ repository: z.object({ id: z.string().uuid(), project: z.object({ id: z.string().uuid() }) }), pullRequestId: z.number().int().positive().optional(), refUpdates: z.array(z.object({ name: z.string().max(1000) })).max(100).optional() }) });
const limit = 1_048_576;
async function jsonBody(request: Request): Promise<unknown> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new AzureReposError('Content-Type must be application/json.', 415);
  const reader = request.body?.getReader();
  if (!reader) throw new AzureReposError('JSON body is required.');
  let size = 0; const chunks: Uint8Array[] = [];
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > limit) { await reader.cancel(); throw new AzureReposError('Request body is too large.', 413); } chunks.push(value); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) { if (error instanceof AzureReposError) throw error; throw new AzureReposError('Invalid JSON body.'); }
  finally { reader.releaseLock(); }
}
export function validWebhookAuthorization(header: string | null, secret?: string): boolean {
  if (!secret || secret.length < 32 || !header) return false;
  const expected = Buffer.from(`Basic ${Buffer.from(`kepler:${secret}`).toString('base64')}`);
  const supplied = Buffer.from(header);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
export class AzureReposIntegration implements FactoryIntegration {
  readonly id = 'azure-repos';
  readonly versionControl: AzureReposVersionControl;
  readonly api: AzureReposApi;
  private readonly config: AzureReposConfig;
  constructor(config: AzureReposConfig) {
    if (config.webhookSecret && config.webhookSecret.length < 32) throw new AzureReposError('AZURE_DEVOPS_WEBHOOK_SECRET must contain at least 32 characters.');
    this.config = { ...config, factoryOrgId: config.factoryOrgId.trim() };
    this.api = new AzureReposApi(config);
    this.versionControl = new AzureReposVersionControl(this.api, this.config.factoryOrgId);
  }
  initialize(input: Parameters<NonNullable<FactoryIntegration['initialize']>>[0]) {
    if (input.sourceControl) this.versionControl.initialize({ storage: input.sourceControl });
  }
  async hasActiveConnections() { try { await this.api.repositories(); return true; } catch { return false; } }
  diagnostics() { return { configured: true, project: this.api.project, organizationUrl: this.api.organizationUrl, webhooksEnabled: Boolean(this.config.webhookSecret) }; }
  routes(ctx: IntegrationContext) {
    const origin = new URL(ctx.baseUrl ?? 'http://localhost:4111').origin;
    const tenant = async (c: ReturnType<typeof loose>, admin = false) => {
      await ctx.auth.ensureUser(c);
      const user = ctx.auth.tenant(c);
      if (!ctx.auth.enabled() || !user?.orgId) throw new AzureReposError('Sign in to a Kepler organization first.', 401);
      this.versionControl.assertOrg(user.orgId);
      if (admin && !await ctx.auth.isOrganizationAdmin(c, user.orgId)) throw new AzureReposError('A Kepler organization administrator must link Azure repositories.', 403);
      return { orgId: user.orgId, userId: user.userId };
    };
    const errorResponse = (c: ReturnType<typeof loose>, error: unknown) => {
      const known = error instanceof AzureReposError;
      const status = known && [400, 401, 403, 404, 409, 413, 415, 429, 501, 502, 503].includes(error.status) ? error.status : 502;
      return new Response(JSON.stringify({ error: 'azure_repos_error', message: known ? error.message : 'Azure Repos request failed. Check server connectivity and configuration.' }), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    };
    const guarded = (handler: (c: ReturnType<typeof loose>) => Promise<Response>) => async (context: unknown) => { const c = loose(context); try { return await handler(c); } catch (error) { return errorResponse(c, error); } };
    return [
      registerApiRoute('/auth/azure-repos/setup', { method: 'GET', requiresAuth: false, handler: guarded(async c => {
        await tenant(c, true);
        return new Response(azureReposSetupPage, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" } });
      }) }),
      registerApiRoute('/web/azure-repos/status', { method: 'GET', requiresAuth: false, handler: guarded(async c => { await tenant(c); await this.api.repositories(); return c.json({ enabled: true, ...this.diagnostics() }); }) }),
      registerApiRoute('/web/azure-repos/repositories', { method: 'GET', requiresAuth: false, handler: guarded(async c => {
        const user = await tenant(c, true);
        const [repositories, factories] = await Promise.all([this.api.repositories(), ctx.storage.projects.list({ orgId: user.orgId })]);
        return c.json({ ...this.diagnostics(), repositories: repositories.map(r => ({ id: r.id, name: `${r.project.name}/${r.name}`, defaultBranch: r.defaultBranch?.replace(/^refs\/heads\//, '') ?? null })), factories: factories.map(f => ({ id: f.id, name: f.name })) });
      }) }),
      registerApiRoute('/web/azure-repos/link', { method: 'POST', requiresAuth: false, handler: guarded(async c => {
        const user = await tenant(c, true);
        if (c.req.header('origin') !== origin) throw new AzureReposError('Repository linking requires a same-origin request.', 403);
        const parsed = linkSchema.safeParse(await jsonBody(c.req.raw));
        if (!parsed.success) throw new AzureReposError('Choose an existing Factory or enter a new Factory name, and select an Azure repository.');
        const input = parsed.data;
        if ('factoryProjectId' in input && !await ctx.storage.projects.get({ orgId: user.orgId, id: input.factoryProjectId })) throw new AzureReposError('Factory not found in this organization.', 404);
        const repository = await this.api.repository(input.repositoryId);
        if (!repository.defaultBranch) throw new AzureReposError('Initialize the Azure repository with a default branch before linking it.', 409);
        const factoryProjectId = 'factoryProjectId' in input ? input.factoryProjectId : (await ctx.storage.projects.create({ ...user, input: { name: input.factoryName } })).id;
        const installation = await this.versionControl.registerInstallation({ ...user, installation: { externalId: this.versionControl.installationExternalId } });
        const [registered] = await this.versionControl.registerRepositories({ orgId: user.orgId, installationId: installation.id, repositories: [{ externalId: repository.id, slug: repository.name, defaultBranch: repository.defaultBranch }] });
        const connections = await ctx.storage.sourceControl.connections.list({ orgId: user.orgId, factoryProjectId });
        const connection = connections.find(row => row.installationId === installation.id) ?? await ctx.storage.sourceControl.connections.create({ ...user, factoryProjectId, installationId: installation.id, createdByUserId: user.userId });
        const links = await ctx.storage.sourceControl.projectRepositories.list({ orgId: user.orgId, connectionId: connection.id });
        const link = links.find(row => row.repositoryId === registered.id) ?? await ctx.storage.sourceControl.projectRepositories.link({ orgId: user.orgId, connectionId: connection.id, repositoryId: registered.id });
        return c.json({ linked: true, projectRepositoryId: link.id, factoryProjectId });
      }) }),
      registerApiRoute('/auth/azure-repos/webhook', { method: 'POST', requiresAuth: false, handler: guarded(async c => {
        if (!this.config.webhookSecret) throw new AzureReposError('Azure service hooks are not enabled.', 503);
        if (!validWebhookAuthorization(c.req.header('authorization') ?? null, this.config.webhookSecret)) throw new AzureReposError('Invalid Azure service-hook credentials.', 401);
        const parsed = eventSchema.safeParse(await jsonBody(c.req.raw));
        if (!parsed.success) throw new AzureReposError('Unsupported or malformed Azure service-hook event.');
        const event = parsed.data, orgId = this.config.factoryOrgId;
        const repository = await this.api.repository(event.resource.repository.id);
        if (uuid(repository.project.id) !== uuid(event.resource.repository.project.id)) throw new AzureReposError('Azure webhook project does not match the repository.', 403);
        const targets = (await ctx.storage.sourceControl.projectRepositories.listByExternalRepository({ installationExternalId: this.versionControl.installationExternalId, repositoryExternalId: repository.id })).filter(t => t.orgId === orgId);
        if (!targets.length) return c.json({ accepted: true, ignored: 'repository_not_linked' });
        // Push builds are already debounced/claimed by Factory. Record bounded event metadata, not raw payloads.
        const deliveryKey = `webhook:${repository.id}`;
        const saved = await ctx.storage.generic.settings.get(orgId, deliveryKey);
        const deliveries = Array.isArray(saved?.deliveries) ? saved.deliveries.filter((id): id is string => typeof id === 'string') : [];
        if (deliveries.includes(event.id)) return c.json({ accepted: true, duplicate: true });
        if (event.eventType === 'git.push') {
          for (const target of targets) for (const ref of event.resource.refUpdates ?? []) ctx.hooks?.onRepositoryPush?.({ orgId, factoryProjectId: target.factoryProjectId, projectRepository: target.projectRepository, ref: ref.name, defaultBranch: repository.defaultBranch?.replace(/^refs\/heads\//, '') ?? 'main' });
        } else {
          if (!event.resource.pullRequestId) throw new AzureReposError('Pull-request service hook is missing its pull-request ID.');
          const pr = await this.api.request<AzurePullRequest>(this.api.prPath(repository.id, String(event.resource.pullRequestId)));
          await ctx.storage.generic.settings.save(orgId, `pull-request:${repository.id}:${pr.pullRequestId}`, { status: pr.status, headSha: pr.lastMergeSourceCommit?.commitId ?? null, receivedAt: new Date().toISOString() });
        }
        await ctx.storage.generic.settings.save(orgId, deliveryKey, { deliveries: [...deliveries, event.id].slice(-256), lastEventType: event.eventType, receivedAt: new Date().toISOString() });
        return c.json({ accepted: true });
      }) }),
    ];
  }
}