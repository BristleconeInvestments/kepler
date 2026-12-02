# Azure Repos integration

This integration targets **Azure DevOps Services** at `https://dev.azure.com/<organization>` and one Azure project. Azure DevOps Server/on-premises URLs, TFVC, and Azure Boards intake are not supported. Linear can remain the issue source.

## Configure credentials

1. In Azure DevOps, open **User settings → Personal access tokens → New Token**. Select the organization containing your code, choose an expiration, and grant **Code (Read & write)**. Use an account that can read the selected repositories, contribute branches, and create pull requests. Branch policies still apply. The PAT cannot grant permissions its owner lacks.
2. Put the token in the local `.env` file, never in chat or a committed file. This adapter uses a PAT because Factory's local Git broker supplies username/password credentials. It does not implement Entra token refresh.
3. Sign in to Kepler. Open `http://localhost:4111/auth/me` and copy `user.organizationId`. This is the **Kepler/WorkOS organization**, not the Azure organization or project ID. The person linking repositories must administer this Kepler organization.
4. Configure:

```dotenv
AZURE_DEVOPS_ORGANIZATION_URL=https://dev.azure.com/your-organization
AZURE_DEVOPS_PROJECT=Your Project
AZURE_DEVOPS_PAT=your-organization-scoped-pat
AZURE_DEVOPS_FACTORY_ORG_ID=org_your_workos_organization
# Required when GitHub's webhook secret is not configured; keep stable across restarts.
FACTORY_STATE_SECRET=a-long-random-stable-secret
```

All four `AZURE_DEVOPS_*` connection values must be present or all absent. Partial configuration fails startup. A configured credential is available only within `AZURE_DEVOPS_FACTORY_ORG_ID`; another signed-in organization cannot list, link, or obtain access to its repositories.

GitHub is optional: leave all `GITHUB_APP_*` values unset for an Azure-only server. Existing GitHub and Linear configuration continues to work. Keep `WORKOS_*`, database, and credential-encryption settings.

5. Restart with `pnpm run dev`.

## Link a repository

1. Sign in as the configured Kepler organization's administrator.
2. Open **http://localhost:4111/auth/azure-repos/setup**. Azure Repos does not appear as a new option in Factory's bundled GitHub/GitLab picker; use this dedicated page.
3. Select a repository, then an existing destination Factory, or enter a name to create a new Factory. The Azure repository must already have a default branch.
4. Select **Link repository**. Repository metadata is fetched from Azure and saved in Factory's provider-scoped source-control storage. PATs are not stored in those rows or embedded in clone URLs.
5. Return to Kepler, open the Factory, configure its repository environment and model, then start a session. Factory's generic source-control adapter supplies authenticated Git access and PR operations.
6. If using Linear, connect it in **Settings → Work Intake**, choose projects/teams, and route those sources to this Factory.

## Supported operations

- Repository discovery, registration, linking, and authenticated clone/fetch/push through Factory's local Git broker.
- List, read, create, update, abandon, reopen, and complete pull requests; native draft creation.
- Merge, squash, and rebase completion requests. Completion includes the current source SHA, keeps branch policies enabled, and leaves source branches intact. Azure may complete asynchronously; reread the PR for the final status.
- Read/create/update/delete discussion comments and inline comments; reply to and resolve inline threads. New inline comments are checked against the current source head before posting.
- List reviewer votes and add/remove reviewers using Azure identity UUIDs. Existing reviewer votes are preserved when requesting an already-listed reviewer.
- Publish commit statuses under the `kepler` genre.

All writes are attributed to the PAT owner. The adapter deliberately rejects submitting, dismissing, or editing reviewer votes as an individual Kepler user, and rejects pending/draft-review operations. Azure has no directly equivalent pending-review object, and a shared PAT must not impersonate a signed-in user. A 501 response explains these unsupported operations.

## Optional Azure service hooks

Use a **public HTTPS** origin for service hooks; Azure cannot deliver to localhost. Creating an inbound public endpoint or subscription is a separate operator action.

1. Generate a random password of at least 32 characters and configure `AZURE_DEVOPS_WEBHOOK_SECRET` in `.env`.
2. In Azure **Project settings → Service hooks**, create a **Web Hooks** subscription.
3. Target `<your-public-kepler-origin>/auth/azure-repos/webhook` and configure HTTP Basic authentication: username `kepler`, password matching `AZURE_DEVOPS_WEBHOOK_SECRET`.
4. Subscribe to **Code pushed**, **Pull request created**, **Pull request updated**, and **Pull request merge attempted** as needed (`git.push`, `git.pullrequest.created`, `git.pullrequest.updated`, `git.pullrequest.merged`). Filter to the intended repository.
5. Test delivery. Requests without the configured secret fail closed. Payloads are limited to 1 MiB, and repository/project identity is checked against Azure. Only linked repositories in the configured Kepler organization are processed.

Push events invoke Factory's existing environment-build hook, subject to its build-on-push settings and debounce. PR events refresh a bounded, metadata-only PR snapshot in integration storage. They **do not automatically create Review board cards or wake review sessions** in this implementation. Open/read PRs through Factory's generic source-control tools. Sequential duplicate deliveries are skipped for the last 256 event IDs per repository; across replicas, push-build claims/debounce remain Factory-owned. No raw webhook payload is persisted.

## Verify and troubleshoot

```powershell
pnpm run check
pnpm run test:azure
```

The tests use mocked Azure HTTP responses and storage; they do not modify your real repositories. They cover organization isolation, credential scoping, redirect refusal, merge guards, comments, linking, and service-hook authentication.

- **401 from setup:** sign in to Kepler first.
- **403:** check the configured WorkOS org ID, the user's org-admin role, and Azure project scope.
- **Azure 401/403:** check token expiry, Code scope, and the PAT owner's project/repository permissions.
- **Empty repository:** initialize its default branch before linking.
- **Missing repo picker option:** open the dedicated setup page above.
- **Webhook 503:** configure the webhook secret and restart.
- **Live validation:** supply the organization/project/PAT locally, link a test repository, start a session, and create a test PR. No live Azure credential is bundled with this implementation.

API references: [repositories](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/repositories/list?view=azure-devops-rest-7.1), [pull requests](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/create?view=azure-devops-rest-7.1), [completion](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/update?view=azure-devops-rest-7.1), [service hooks](https://learn.microsoft.com/en-us/azure/devops/service-hooks/services/webhooks?view=azure-devops).