/** Azure DevOps Services REST client. All credentialed requests stay on one configured organization. */
export class AzureReposError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = 'AzureReposError'; }
}
export interface Identity { id: string; displayName?: string; uniqueName?: string; isContainer?: boolean; vote?: number; }
export interface AzureRepository { id: string; name: string; defaultBranch?: string; project: { id: string; name: string }; }
export interface AzurePullRequest {
  pullRequestId: number; title: string; description?: string; status: 'active' | 'abandoned' | 'completed';
  isDraft?: boolean; createdBy?: Identity; reviewers?: Identity[]; creationDate: string; closedDate?: string;
  sourceRefName: string; targetRefName: string; lastMergeSourceCommit?: { commitId: string };
  lastMergeCommit?: { commitId: string }; mergeStatus?: string;
}
export interface AzureComment { id: number; content?: string; author?: Identity; publishedDate?: string; lastUpdatedDate?: string; isDeleted?: boolean; commentType?: string | number; parentCommentId?: number; }
export interface AzureThread { id: number; comments?: AzureComment[]; isDeleted?: boolean; status?: string | number; threadContext?: { filePath: string; leftFileStart?: { line: number }; rightFileStart?: { line: number } }; }
export interface AzureReposConfig {
  organizationUrl: string; project: string; personalAccessToken: string; factoryOrgId: string;
  webhookSecret?: string; fetchImpl?: typeof fetch;
}
export function uuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new AzureReposError('Expected an Azure repository or identity UUID.');
  return value.toLowerCase();
}
export function positiveId(value: string): string {
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new AzureReposError('Expected a positive numeric Azure pull-request or comment ID.');
  return value;
}
export function branchRef(branch: string): string {
  const name = branch.replace(/^refs\/heads\//, '');
  if (!name || name.startsWith('-') || /[\s~^:?*\[\\\x00-\x1f\x7f]/.test(name) || name.includes('..') || name.includes('@{') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.split('/').some(p => !p || p.startsWith('.') || p.endsWith('.lock'))) throw new AzureReposError('Invalid Git branch name.');
  return `refs/heads/${name}`;
}
export class AzureReposApi {
  readonly organizationUrl: string;
  readonly project: string;
  private readonly token: string;
  private readonly fetcher: typeof fetch;
  constructor(config: AzureReposConfig) {
    const url = new URL(config.organizationUrl);
    if (url.protocol !== 'https:' || url.hostname !== 'dev.azure.com' || url.port || url.username || url.password || url.search || url.hash || !/^\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) throw new AzureReposError('AZURE_DEVOPS_ORGANIZATION_URL must be https://dev.azure.com/your-organization.');
    if (!config.project.trim() || !config.personalAccessToken.trim() || !config.factoryOrgId.trim()) throw new AzureReposError('Azure project, token, and Kepler organization ID are required.');
    this.organizationUrl = url.origin + url.pathname.replace(/\/$/, '');
    this.project = config.project.trim();
    this.token = config.personalAccessToken.trim();
    this.fetcher = config.fetchImpl ?? fetch;
  }
  async request<T>(path: string, method = 'GET', body?: unknown, query: Record<string, string> = {}): Promise<T> {
    if (!path.startsWith('/_apis/')) throw new AzureReposError('Invalid Azure API path.');
    const url = new URL(`${this.organizationUrl}/${encodeURIComponent(this.project)}${path}`);
    url.searchParams.set('api-version', '7.1');
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const response = await this.fetcher(url, {
      method, redirect: 'manual', signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Basic ${Buffer.from(`kepler:${this.token}`).toString('base64')}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new AzureReposError(`Azure DevOps request failed (HTTP ${response.status}). Check token validity, Code permissions, and project access.`, response.status);
    if (response.status === 204) return undefined as T;
    if (!response.headers.get('content-type')?.includes('json')) throw new AzureReposError('Azure returned a sign-in page instead of JSON. Check the configured token.', 502);
    return await response.json() as T;
  }
  async repositories(): Promise<AzureRepository[]> {
    const result = await this.request<{ value: AzureRepository[] }>('/_apis/git/repositories');
    return result.value;
  }
  async repository(id: string): Promise<AzureRepository> {
    const repository = await this.request<AzureRepository>(`/_apis/git/repositories/${uuid(id)}`);
    if (![repository.project.id, repository.project.name].some(value => value.toLowerCase() === this.project.toLowerCase())) throw new AzureReposError('Repository belongs to a different Azure project.', 403);
    uuid(repository.project.id);
    return repository;
  }
  repoPath(id: string): string { return `/_apis/git/repositories/${uuid(id)}`; }
  prPath(repo: string, pr: string): string { return `${this.repoPath(repo)}/pullrequests/${positiveId(pr)}`; }
  cloneUrl(repository: AzureRepository): string { return `${this.organizationUrl}/${encodeURIComponent(repository.project.id)}/_git/${uuid(repository.id)}`; }
  prUrl(repo: string, pr: string): string { return `${this.organizationUrl}/${encodeURIComponent(this.project)}/_git/${uuid(repo)}/pullrequest/${positiveId(pr)}`; }
  /** Factory's local Git broker uses Basic auth with this username/token, despite the legacy scheme name. */
  async access(id: string) {
    const repository = await this.repository(id);
    return { cloneUrl: this.cloneUrl(repository), authorization: { scheme: 'bearer' as const, username: 'kepler', token: this.token } };
  }
}