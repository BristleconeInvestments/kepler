import type * as V from '@mastra/factory/capabilities/version-control';
import type { IntegrationConnection } from '@mastra/factory/capabilities/connection';
import type { SourceControlStorageHandle } from '@mastra/factory/storage/domains/source-control/base';
import { AzureReposApi, AzureReposError, branchRef, positiveId, uuid } from './api.js';
import type { AzurePullRequest, AzureThread, AzureComment, Identity } from './api.js';

const unsupported = (operation: string): never => { throw new AzureReposError(`${operation} is not supported by Azure Repos. Use published comments and reviewer votes instead.`, 501); };
const branch = (value: string) => value.replace(/^refs\/heads\//, '');
const cursor = (value?: string) => { if (value !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) throw new AzureReposError('Invalid pagination cursor.'); return Number(value ?? 0); };
const pageSize = 100;
// Factory's Git broker requires path-safe slugs; Azure display names may contain spaces.
const slugSegment = (value: string) => value.normalize('NFKD').replace(/[^a-zA-Z0-9_.-]/g, '-').replace(/^[.-]+|[.-]+$/g, '') || 'repository';
function commentId(value: string) {
  const parts = value.split(':');
  if (parts.length !== 3) throw new AzureReposError('Invalid Azure comment reference.');
  return { pr: positiveId(parts[0]), thread: positiveId(parts[1]), comment: positiveId(parts[2]) };
}
export class AzureReposVersionControl implements V.VersionControl {
  private storage?: SourceControlStorageHandle;
  readonly installationExternalId: string;
  private readonly marker: string;
  constructor(readonly api: AzureReposApi, readonly factoryOrgId: string) {
    this.installationExternalId = `${api.organizationUrl}/${api.project}`;
    this.marker = `azure-repos:${this.installationExternalId}`;
  }
  initialize({ storage }: { storage: SourceControlStorageHandle }) { this.storage = storage; }
  private get db() { if (!this.storage) throw new AzureReposError('Azure Repos storage is not initialized.', 503); return this.storage; }
  assertOrg(orgId: string) { if (orgId !== this.factoryOrgId) throw new AzureReposError('Azure Repos is not configured for this Kepler organization.', 403); }
  private check(connection: IntegrationConnection) {
    if (connection.type !== 'oauth' || connection.accessToken !== this.marker) throw new AzureReposError('Invalid Azure Repos connection reference.', 403);
  }
  async registerInstallation(input: Parameters<V.VersionControl['registerInstallation']>[0]) {
    this.assertOrg(input.orgId);
    if (input.installation.externalId !== this.installationExternalId) throw new AzureReposError('Azure installation does not match the configured project.', 403);
    return this.db.installations.upsert({ orgId: input.orgId, connectedByUserId: input.userId, externalId: this.installationExternalId, accountName: this.api.project, accountType: 'azure-devops-project', providerMetadata: { organizationUrl: this.api.organizationUrl, project: this.api.project } });
  }
  async registerRepositories(input: Parameters<V.VersionControl['registerRepositories']>[0]) {
    this.assertOrg(input.orgId);
    const installation = await this.db.installations.get({ orgId: input.orgId, id: input.installationId });
    if (installation?.externalId !== this.installationExternalId) throw new AzureReposError('Azure installation not found.', 404);
    // Fetch canonical metadata; never trust caller-supplied clone URLs, branch names, or slugs.
    const repositories = await Promise.all(input.repositories.map(r => this.api.repository(r.externalId)));
    return Promise.all(repositories.map(r => this.db.repositories.upsert({ orgId: input.orgId, input: { installationId: input.installationId, externalId: uuid(r.id), slug: `${slugSegment(r.project.name)}/${slugSegment(r.name)}-${uuid(r.id)}`, defaultBranch: branch(r.defaultBranch ?? 'refs/heads/main'), providerMetadata: { projectId: r.project.id, projectName: r.project.name, repositoryName: r.name } } })));
  }
  async getRepositoryTarget(input: { orgId: string; repositoryId: string }) {
    this.assertOrg(input.orgId);
    const repository = await this.db.repositories.get({ orgId: input.orgId, id: input.repositoryId });
    if (!repository) throw new AzureReposError('Azure repository not found.', 404);
    const installation = await this.db.installations.get({ orgId: input.orgId, id: repository.installationId });
    if (installation?.externalId !== this.installationExternalId) throw new AzureReposError('Azure installation not found.', 404);
    return { connection: { type: 'oauth' as const, accessToken: this.marker }, sourceId: uuid(repository.externalId) };
  }
  async getRepositoryAccess(input: { orgId: string; repositoryId: string }) { return this.api.access((await this.getRepositoryTarget(input)).sourceId); }
  private pr(value: AzurePullRequest, repo: string): V.PullRequest {
    return { id: String(value.pullRequestId), title: value.title, url: this.api.prUrl(repo, String(value.pullRequestId)), author: value.createdBy?.uniqueName ?? value.createdBy?.displayName ?? null, requestedReviewers: (value.reviewers ?? []).map(r => r.id), body: value.description ?? null, state: value.status === 'active' ? 'open' : 'closed', draft: Boolean(value.isDraft), merged: value.status === 'completed', mergeable: value.mergeStatus === 'succeeded' ? true : value.mergeStatus === 'conflicts' || value.mergeStatus === 'failure' ? false : null, baseBranch: branch(value.targetRefName), headBranch: branch(value.sourceRefName), headSha: value.lastMergeSourceCommit?.commitId ?? '', createdAt: value.creationDate, updatedAt: value.closedDate ?? value.creationDate };
  }
  private async rawPr(input: V.PullRequestRef) { this.check(input.connection); return this.api.request<AzurePullRequest>(this.api.prPath(input.sourceId, input.pullRequestId)); }
  async listPullRequests(input: V.ListPullRequestsInput): Promise<V.PullRequestPage> {
    this.check(input.connection);
    const offset = cursor(input.cursor);
    const result = await this.api.request<{ value: AzurePullRequest[] }>(`${this.api.repoPath(input.sourceId)}/pullrequests`, 'GET', undefined, { 'searchCriteria.status': input.state === 'open' || input.state === undefined ? 'active' : 'all', '$top': String(pageSize), '$skip': String(offset) });
    return { pullRequests: result.value.filter(p => input.state !== 'closed' || p.status !== 'active').filter(p => input.includeDrafts !== false || !p.isDraft).map(p => this.pr(p, input.sourceId)), nextCursor: result.value.length === pageSize ? String(offset + pageSize) : null };
  }
  async getPullRequest(input: V.PullRequestRef) { try { return this.pr(await this.rawPr(input), input.sourceId); } catch (e) { if (e instanceof AzureReposError && e.status === 404) return null; throw e; } }
  async createPullRequest(input: V.CreatePullRequestInput) {
    this.check(input.connection);
    return this.pr(await this.api.request<AzurePullRequest>(`${this.api.repoPath(input.sourceId)}/pullrequests`, 'POST', { title: input.title, description: input.body ?? '', sourceRefName: branchRef(input.headBranch), targetRefName: branchRef(input.baseBranch), isDraft: input.draft ?? false }), input.sourceId);
  }
  async updatePullRequest(input: V.UpdatePullRequestInput) {
    this.check(input.connection);
    return this.pr(await this.api.request<AzurePullRequest>(this.api.prPath(input.sourceId, input.pullRequestId), 'PATCH', { ...(input.title === undefined ? {} : { title: input.title }), ...(input.body === undefined ? {} : { description: input.body ?? '' }), ...(input.baseBranch === undefined ? {} : { targetRefName: branchRef(input.baseBranch) }), ...(input.state === undefined ? {} : { status: input.state === 'closed' ? 'abandoned' : 'active' }) }), input.sourceId);
  }
  closePullRequest(input: V.PullRequestRef) { return this.updatePullRequest({ ...input, state: 'closed' }); }
  async mergePullRequest(input: V.MergePullRequestInput): Promise<V.MergePullRequestResult> {
    const current = await this.rawPr(input);
    if (current.status !== 'active' || current.isDraft) throw new AzureReposError('Only an active, non-draft Azure pull request can be merged.', 409);
    if (!current.lastMergeSourceCommit?.commitId) throw new AzureReposError('Azure did not return the source commit; refusing to merge without a head guard.', 409);
    const result = await this.api.request<AzurePullRequest>(this.api.prPath(input.sourceId, input.pullRequestId), 'PATCH', { status: 'completed', lastMergeSourceCommit: current.lastMergeSourceCommit, completionOptions: { mergeStrategy: input.method === 'squash' ? 'squash' : input.method === 'rebase' ? 'rebase' : 'noFastForward', mergeCommitMessage: [input.commitTitle, input.commitMessage].filter(Boolean).join('\n\n') || undefined, bypassPolicy: false, deleteSourceBranch: false } });
    const merged = result.status === 'completed';
    return { merged, message: merged ? 'Azure pull request completed.' : 'Azure accepted completion; merge is still pending. Re-read the pull request for its final status.', sha: result.lastMergeCommit?.commitId ?? null };
  }
  private async threads(input: V.PullRequestRef): Promise<AzureThread[]> { this.check(input.connection); return (await this.api.request<{ value: AzureThread[] }>(`${this.api.prPath(input.sourceId, input.pullRequestId)}/threads`)).value; }
  private comment(input: V.PullRequestRef, thread: AzureThread, c: AzureComment): V.PullRequestComment {
    return { id: `${input.pullRequestId}:${thread.id}:${c.id}`, url: `${this.api.prUrl(input.sourceId, input.pullRequestId)}?discussionId=${thread.id}`, author: c.author?.uniqueName ?? c.author?.displayName ?? null, body: c.content ?? '', createdAt: c.publishedDate ?? '', updatedAt: c.lastUpdatedDate ?? c.publishedDate ?? '' };
  }
  async listComments(input: V.ListPullRequestCommentsInput): Promise<V.PullRequestCommentPage> {
    if (input.cursor) throw new AzureReposError('Azure thread listing does not use cursors.');
    return { comments: (await this.threads(input)).filter(t => !t.isDeleted && !t.threadContext).flatMap(t => (t.comments ?? []).filter(c => !c.isDeleted && (c.commentType === 'text' || c.commentType === 1)).map(c => this.comment(input, t, c))), nextCursor: null };
  }
  async createComment(input: V.CreatePullRequestCommentInput) {
    this.check(input.connection);
    const thread = await this.api.request<AzureThread>(`${this.api.prPath(input.sourceId, input.pullRequestId)}/threads`, 'POST', { comments: [{ content: input.body, commentType: 1 }], status: 1 });
    if (!thread.comments?.[0]) throw new AzureReposError('Azure did not return the created comment.', 502);
    return this.comment(input, thread, thread.comments[0]);
  }
  async updateComment(input: V.UpdatePullRequestCommentInput) {
    this.check(input.connection); const id = commentId(input.commentId);
    const c = await this.api.request<AzureComment>(`${this.api.prPath(input.sourceId, id.pr)}/threads/${id.thread}/comments/${id.comment}`, 'PATCH', { content: input.body });
    return this.comment({ ...input, pullRequestId: id.pr }, { id: Number(id.thread) }, c);
  }
  async deleteComment(input: V.DeletePullRequestCommentInput) { this.check(input.connection); const id = commentId(input.commentId); await this.api.request(`${this.api.prPath(input.sourceId, id.pr)}/threads/${id.thread}/comments/${id.comment}`, 'DELETE'); }
  private review(input: V.PullRequestRef, r: Identity): V.Review {
    return { id: r.id, url: this.api.prUrl(input.sourceId, input.pullRequestId), author: r.uniqueName ?? r.displayName ?? null, body: null, state: (r.vote ?? 0) >= 5 ? 'approved' : (r.vote ?? 0) < 0 ? 'changes-requested' : 'pending', commitId: null, submittedAt: null };
  }
  async listReviews(input: V.ListReviewsInput): Promise<V.ReviewPage> { return { reviews: ((await this.rawPr(input)).reviewers ?? []).map(r => this.review(input, r)), nextCursor: null }; }
  async getReview(input: V.ReviewRef) { const r = ((await this.rawPr(input)).reviewers ?? []).find(r => r.id === input.reviewId); return r ? this.review(input, r) : null; }
  async createReview(_input: V.CreateReviewInput): Promise<V.Review> { return unsupported('Submitting a review as a Kepler user with a shared Azure PAT'); }
  async updateReview(_input: V.UpdateReviewInput): Promise<V.Review> { return unsupported('Editing a reviewer vote as a text review'); }
  async submitReview(_input: V.SubmitReviewInput): Promise<V.Review> { return unsupported('Submitting a pending review'); }
  async dismissReview(_input: V.DismissReviewInput): Promise<V.Review> { return unsupported('Dismissing another reviewer’s vote'); }
  async deletePendingReview(_input: V.ReviewRef): Promise<void> { return unsupported('Deleting a pending review'); }
  async listReviewComments(input: V.ListReviewCommentsInput): Promise<V.ReviewCommentPage> {
    if (input.cursor) throw new AzureReposError('Azure thread listing does not use cursors.');
    const pr = await this.rawPr(input);
    return { comments: (await this.threads(input)).filter(t => !t.isDeleted && t.threadContext).flatMap(t => (t.comments ?? []).filter(c => !c.isDeleted && (c.commentType === 'text' || c.commentType === 1)).map(c => ({ ...this.comment(input, t, c), path: t.threadContext!.filePath, line: t.threadContext!.rightFileStart?.line ?? t.threadContext!.leftFileStart?.line ?? null, side: t.threadContext!.rightFileStart ? 'right' as const : 'left' as const, commitId: pr.lastMergeSourceCommit?.commitId ?? '', replyToId: c.parentCommentId ? `${input.pullRequestId}:${t.id}:${c.parentCommentId}` : null }))), nextCursor: null };
  }
  async createReviewComment(input: V.CreateReviewCommentInput): Promise<V.ReviewComment> {
    this.check(input.connection);
    let thread: AzureThread;
    if (input.replyToId) {
      const id = commentId(input.replyToId);
      if (id.pr !== input.pullRequestId) throw new AzureReposError('Reply belongs to another pull request.');
      thread = await this.api.request<AzureThread>(`${this.api.prPath(input.sourceId, id.pr)}/threads/${id.thread}`);
      if (!thread.threadContext) throw new AzureReposError('Reply target is not an inline review thread.');
      const reply = await this.api.request<AzureComment>(`${this.api.prPath(input.sourceId, id.pr)}/threads/${id.thread}/comments`, 'POST', { content: input.body, parentCommentId: Number(id.comment), commentType: 1 });
      thread = await this.api.request<AzureThread>(`${this.api.prPath(input.sourceId, id.pr)}/threads/${id.thread}`);
      const context = thread.threadContext;
      if (!context) throw new AzureReposError('Reply target is not an inline review thread.');
      return { ...this.comment(input, thread, reply), path: context.filePath, line: context.rightFileStart?.line ?? context.leftFileStart?.line ?? null, side: context.rightFileStart ? 'right' : 'left', commitId: (await this.rawPr(input)).lastMergeSourceCommit?.commitId ?? '', replyToId: input.replyToId };
    }
    if (!input.path || !input.line || input.line < 1 || !Number.isInteger(input.line)) throw new AzureReposError('Inline comments need a path and positive line number.');
    const current = await this.rawPr(input);
    if (input.commitId !== current.lastMergeSourceCommit?.commitId) throw new AzureReposError('The pull-request head changed; re-read it before commenting.', 409);
    if (input.startSide && input.startSide !== input.side) throw new AzureReposError('Azure inline ranges cannot span both diff sides.');
    const side = input.side === 'left' ? 'left' : 'right';
    thread = await this.api.request<AzureThread>(`${this.api.prPath(input.sourceId, input.pullRequestId)}/threads`, 'POST', { comments: [{ content: input.body, commentType: 1 }], status: 1, threadContext: { filePath: input.path.startsWith('/') ? input.path : `/${input.path}`, [`${side}FileStart`]: { line: input.startLine ?? input.line, offset: 1 }, [`${side}FileEnd`]: { line: input.line, offset: 1 } } });
    if (!thread.comments?.[0]) throw new AzureReposError('Azure did not return the review comment.', 502);
    return { ...this.comment(input, thread, thread.comments[0]), path: input.path, line: input.line, side, commitId: input.commitId, replyToId: null };
  }
  async updateReviewComment(input: V.UpdateReviewCommentInput): Promise<V.ReviewComment> {
    const id = commentId(input.commentId);
    const existing = (await this.listReviewComments({ ...input, pullRequestId: id.pr })).comments.find(c => c.id === input.commentId);
    if (!existing) throw new AzureReposError('Inline review comment not found.', 404);
    return { ...existing, ...await this.updateComment(input) };
  }
  deleteReviewComment(input: V.DeleteReviewCommentInput) { return this.deleteComment(input); }
  async resolveReviewThread(input: V.ResolveReviewThreadInput) { this.check(input.connection); const id = commentId(input.commentId); await this.api.request(`${this.api.prPath(input.sourceId, id.pr)}/threads/${id.thread}`, 'PATCH', { status: input.resolved ? 'fixed' : 'active' }); }
  private requested(reviewers: Identity[]): V.RequestedReviewers { return { users: reviewers.filter(r => !r.isContainer).map(r => r.id), teams: reviewers.filter(r => r.isContainer).map(r => r.id) }; }
  async listRequestedReviewers(input: V.PullRequestRef) { return this.requested((await this.rawPr(input)).reviewers ?? []); }
  async requestReviewers(input: V.UpdateReviewersInput) {
    this.check(input.connection);
    const currentIds = new Set(((await this.rawPr(input)).reviewers ?? []).map(r => r.id.toLowerCase()));
    for (const id of new Set([...input.users ?? [], ...input.teams ?? []].map(uuid))) {
      if (!currentIds.has(id)) await this.api.request(`${this.api.prPath(input.sourceId, input.pullRequestId)}/reviewers/${id}`, 'PUT', { id });
    }
    return this.listRequestedReviewers(input);
  }
  async removeRequestedReviewers(input: V.UpdateReviewersInput) {
    this.check(input.connection);
    for (const id of [...input.users ?? [], ...input.teams ?? []]) await this.api.request(`${this.api.prPath(input.sourceId, input.pullRequestId)}/reviewers/${uuid(id)}`, 'DELETE');
    return this.listRequestedReviewers(input);
  }
  async publishCommitCheck(input: V.PublishCommitCheckInput): Promise<V.CommitCheck> {
    this.check(input.connection);
    if (!/^[a-f0-9]{40}$/i.test(input.headSha)) throw new AzureReposError('Expected a full Git commit SHA.');
    const states = { 'in-progress': 'pending', success: 'succeeded', failure: 'failed', neutral: 'notApplicable', cancelled: 'notApplicable', skipped: 'notApplicable' };
    const result = await this.api.request<{ id: number; targetUrl?: string }>(`${this.api.repoPath(input.sourceId)}/commits/${input.headSha}/statuses`, 'POST', { state: states[input.status], description: `${input.title}: ${input.summary}`.slice(0, 256), context: { name: input.name, genre: 'kepler' } });
    return { id: String(result.id), name: input.name, headSha: input.headSha, status: input.status, url: result.targetUrl ?? null };
  }
}