/**
 * Self-hosted Mastra entry for Mastra Factory.
 *
 * Every service is chosen explicitly here and runs on infrastructure you
 * operate: PostgreSQL for storage and recall vectors, WorkOS for sign-in, a
 * GitHub App for source control, and local sandboxes that run agent commands
 * on this machine. Swap any instance for another provider to change it.
 *
 * `mastra build` requires the entry to export a `Mastra` instance named
 * `mastra` constructed by a literal `new Mastra(...)` in THIS file — which is
 * why the factory returns constructor args from `prepare()` instead of the
 * instance.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { Mastra } from '@mastra/core/mastra';
import { MastraAuthWorkos } from '@mastra/auth-workos';
import { E2BFactorySandbox } from '@mastra/e2b';
import { createFactorySecretEncryption, LocalFactorySandbox, MastraFactory } from '@mastra/factory';
import { GithubIntegration } from '@mastra/factory/integrations/github/integration';
import { LinearIntegration } from '@mastra/factory/integrations/linear/integration';
import { PgFactoryStorage, PgVector } from '@mastra/pg';
import { AzureReposIntegration } from './integrations/azure-repos/integration.js';

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required. See .env.example.`);
  return value;
}

// TODO: drop the explicit sandbox once the `@mastra/factory` release that
// defaults it is `latest`. Until then `LocalFactorySandbox` needs its root and
// env spelled out. Only an allow-list of host variables reaches sandbox
// commands, so server secrets such as DATABASE_URL stay out of them.
const SANDBOX_ENV_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

function localSandbox(): LocalFactorySandbox {
  return new LocalFactorySandbox({
    root: join(homedir(), '.mastracode', 'web', 'sandboxes'),
    env: Object.fromEntries(SANDBOX_ENV_KEYS.flatMap(key => (process.env[key] ? [[key, process.env[key]]] : []))),
  });
}

// Where agent commands run. E2B gives each session its own cloud VM, so an agent never sees
// this machine's files or credentials. The local sandbox runs commands as the server's user,
// with full access to its files, so it is refused unless explicitly allowed (for a machine
// dedicated to this Factory). No host environment reaches an E2B sandbox: Factory injects
// GH_TOKEN itself, and per-factory variables are set in Settings, not here.
function chooseSandbox(): E2BFactorySandbox | LocalFactorySandbox {
  const e2bKey = process.env.E2B_API_KEY?.trim();
  if (e2bKey) {
    return new E2BFactorySandbox({
      apiKey: e2bKey,
      defaults: { cpuCount: 2, memoryMb: 4096, idleTimeoutMinutes: 30 },
    });
  }
  if (process.env.FACTORY_ALLOW_LOCAL_SANDBOX?.trim() === '1') {
    console.warn('[kepler] Local sandbox: agent commands run as this user, with access to this machine\'s files.');
    return localSandbox();
  }
  throw new Error('No sandbox configured. Set E2B_API_KEY, or FACTORY_ALLOW_LOCAL_SANDBOX=1 on a machine dedicated to this Factory. See .env.example.');
}

const databaseUrl = requiredEnv('DATABASE_URL');
const linearClientId = process.env.LINEAR_CLIENT_ID?.trim();
const linearClientSecret = process.env.LINEAR_CLIENT_SECRET?.trim();
if (Boolean(linearClientId) !== Boolean(linearClientSecret)) {
  throw new Error('Set both LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET to enable Linear. See .env.example.');
}

const azureKeys = ['AZURE_DEVOPS_ORGANIZATION_URL', 'AZURE_DEVOPS_PROJECT', 'AZURE_DEVOPS_PAT', 'AZURE_DEVOPS_FACTORY_ORG_ID'] as const;
const azureEnabled = azureKeys.some(name => process.env[name]?.trim());
const azureRepos = azureEnabled ? new AzureReposIntegration({
  organizationUrl: requiredEnv('AZURE_DEVOPS_ORGANIZATION_URL'),
  project: requiredEnv('AZURE_DEVOPS_PROJECT'),
  personalAccessToken: requiredEnv('AZURE_DEVOPS_PAT'),
  factoryOrgId: requiredEnv('AZURE_DEVOPS_FACTORY_ORG_ID'),
  webhookSecret: process.env.AZURE_DEVOPS_WEBHOOK_SECRET?.trim(),
}) : undefined;
const githubEnabled = ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET', 'GITHUB_APP_SLUG', 'GITHUB_APP_WEBHOOK_SECRET'].some(name => process.env[name]?.trim());
const stateSecret = process.env.FACTORY_STATE_SECRET?.trim() || process.env.GITHUB_APP_WEBHOOK_SECRET?.trim();
if (!stateSecret) throw new Error('FACTORY_STATE_SECRET is required (legacy GITHUB_APP_WEBHOOK_SECRET is also accepted).');
export const factory = new MastraFactory({
  configVersion: 'factory-self-hosted-v1',
  // Reads WORKOS_API_KEY, WORKOS_CLIENT_ID, and WORKOS_REDIRECT_URI. The redirect defaults to <publicUrl>/auth/callback.
  // Without a fixed cookie password every restart signs everyone out.
  auth: new MastraAuthWorkos({
    fetchMemberships: true,
    session: { cookiePassword: requiredEnv('WORKOS_COOKIE_PASSWORD') },
  }),
  // Encrypts stored model-provider keys and integration secrets at rest.
  secretEncryption: createFactorySecretEncryption({
    primary: { id: 'v1', key: Buffer.from(requiredEnv('FACTORY_CREDENTIAL_ENCRYPTION_KEY'), 'base64') },
  }),
  storage: new PgFactoryStorage({ id: 'factory-storage', connectionString: databaseUrl }),
  vector: new PgVector({ id: 'factory-vectors', connectionString: databaseUrl }),
  integrations: [
    ...(azureRepos ? [azureRepos] : []),
    ...(linearClientId && linearClientSecret
      ? [new LinearIntegration({ clientId: linearClientId, clientSecret: linearClientSecret })]
      : []),
    ...(githubEnabled ? [new GithubIntegration({
      appId: requiredEnv('GITHUB_APP_ID'),
      privateKey: requiredEnv('GITHUB_APP_PRIVATE_KEY'),
      clientId: requiredEnv('GITHUB_APP_CLIENT_ID'),
      clientSecret: requiredEnv('GITHUB_APP_CLIENT_SECRET'),
      slug: requiredEnv('GITHUB_APP_SLUG'),
      webhookSecret: requiredEnv('GITHUB_APP_WEBHOOK_SECRET'),
    })] : []),
  ],
  // E2B when E2B_API_KEY is set; the local sandbox only when explicitly allowed. See chooseSandbox().
  sandbox: chooseSandbox(),
  publicUrl: process.env.MASTRACODE_PUBLIC_URL,
  // Signs OAuth `state` for integration connect flows; stable across restarts.
  stateSecret,
});

const preparedArgs = await factory.prepare();

// Construct the server-owned Mastra HERE so the `new Mastra(...)` literal lives
// in the entry file (see module docs). `prepare()` returns the constructor args
// carrying the controller (via `agentControllers`), storage, and the assembled
// `server` config (middleware + apiRoutes + cors). Keep the worker-relevant
// properties explicit so deploy builds can statically detect the worker topology.
export const mastra = new Mastra({
  ...preparedArgs,
  storage: preparedArgs.storage,
  pubsub: preparedArgs.pubsub,
  workers: preparedArgs.workers,
  workflows: preparedArgs.workflows,
});

await factory.finalize();
