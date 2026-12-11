# Handoff: Kepler on the lab cluster, building Cygnus in E2B

Written 2026-12-10 to pick this work up later. Read it top to bottom before acting: some steps are
yours alone (secrets, admin consoles, approvals), and the order matters.

## The goal

1. **Kepler runs on the MicroK8s lab cluster**, not on a workstation. The cluster hosts only the
   Factory server and its PostgreSQL database.
2. **Kepler's agents run in E2B.** Every build session runs in an E2B sandbox
   (`E2BFactorySandbox`); the cluster pod never runs agent commands itself.
3. **Kepler builds the Cygnus roadmap cards** that make Cygnus run headless, with shared state and
   sandboxed. Cygnus itself lives in `BristleconeInvestments/Loops`.

Who decides and who builds (agreed in Loops PR #203, `docs/factory/CONTRACT.md` § "Who decides and
who builds"):

- **The Loops in-repo factory owns WHAT**: triage, specs, the roadmap (`docs/FACTORY_ROADMAP.md`)
  and the final verification.
- **Kepler builds**, as a general-purpose software factory, from issues labelled `mastra:intake`.
- `human-only` issues are for a person (Azure resources, admin consoles, spikes needing accounts).
  `roadmap:later` issues are parked.

## Where things stand

### Kepler repository (`BristleconeInvestments/kepler`, private)

| Item | State |
|---|---|
| `main` | `07abfbe`. Ruleset "main: human review" (id 28563454): PR + 1 approval, no force-push or deletion, admin bypass only through a PR. No CI check yet. |
| E2B sandbox | Merged. `src/mastra/index.ts` `chooseSandbox()`: E2B when `E2B_API_KEY` is set (2 CPU, 4096 MB, 30 min idle timeout); the local sandbox only when `FACTORY_ALLOW_LOCAL_SANDBOX=1`; otherwise startup throws. |
| **PR #1** <https://github.com/BristleconeInvestments/kepler/pull/1> | **Open, not merged, not applied.** Branch `feat/k8s-deploy`. Adds `Dockerfile`, `.dockerignore`, `deploy/k8s/` (namespace, Postgres, Kepler, Tailscale Ingresses, NetworkPolicies, kustomization, README) and this note. |
| Image | Built and smoke-tested locally on 2026-12-08: 578 MB, runs as `node`, booted in 3.4 s against a throwaway pgvector database and answered `200` on `/auth/me`. A local `kepler:dev` image is still in Docker Desktop. |
| Workstation Kepler | **Stopped** on 2026-12-10 (dev server killed, `docker compose stop`). Its database volume is kept. Do not start it again once the lab copy runs: two servers must never work the same queue. |

The working copy of the branch is the git worktree
`C:\Users\CharlesSelvaraj\.claude\scratch\kepler-k8s`; the main clone is `C:\Data2\Kepler`.

### Lab cluster

- MicroK8s, high availability, three nodes: `192.168.68.119`, `192.168.68.112`,
  `192.168.68.118` (datastore port 19001). The API server answers on `192.168.68.119:16443`.
- **There is no lab kubeconfig on the workstation yet.** `~\.kube\config` holds only the three
  Bristlecone AKS contexts (`bristle-dev/staging/prod-centralus-aks`). Nothing may be applied with
  that file.
- `helm.exe` and `tailscale.exe` are installed on the workstation.

### Loops issues for Kepler

All are labelled `mastra:intake` already; none needs an Azure resource to build. Suggested order:

| Order | Issue | Card | Why here |
|---|---|---|---|
| 1 | #186 | R1.4: Remote gateway mode in `tenant.json` and `mcp render` | Small and self-contained: the first test of Kepler's plan → build → PR flow |
| 2 | #190 | R1.6a: Session-scoped token mint and verify library | Pure library, easy to test in E2B |
| 3 | #191 | R1.6b: Shared gateway accepts session tokens | Builds on #190 |
| 4 | #187 | R1.1a: Key Vault secret reader with an injectable fake | Tested against the fake; no vault needed |
| 5 | #188, #189 | R1.1b/c: `mcp exec`, `mcp headers`, `git-credential` and the gateway secrets file read through the secret reader | Removes `.env` from the loop: the core of running headless |
| 6 | #194 | R3.6: Push the ticket branch after every green slice | A sandboxed run's work survives the sandbox dying |
| 7 | #98, #100, #192 | R2.0 compatibility checks, R2.2a dry-run migration, R2.2b journaled import | Shared state, in that order |
| 8 | #193 | R3.1: Workflow engine bake-off (plan only) | The real run waits on H3.0 (#185, Postgres) |

Proposed, **not yet done** (needs your yes):

- **Hold FQ-174 (#176–#180)**: groom is Cygnus work but not headless/state/sandbox. Remove
  `mastra:intake` from those five until the batch above is moving, or leave them last.
- **Triage #207** ("loop runs must not upload files to tracker issues", LG-0112) into the batch:
  a headless run needs it. It has no labels yet.

Human-only work that the cards above do not depend on, but the full goal does: #195 (Key Vault in
Terraform), #198 (Entra service principal for git/ADO), #200/#201 (storage account, activate the
Azure state backend), #184 (gateway host), #185 (Postgres for the bake-off), #87 (two-machine
rehearsal), #196/#197 (E2B and Managed Agents spikes for the Cygnus loop's own sandbox).

## Next steps, in order

### A. Yours (nobody else can do these)

1. **Lab kubeconfig.** On a lab node run `microk8s config`, and save the output on the
   workstation as `C:\Users\CharlesSelvaraj\.kube\microk8s-lab`. Keep it out of `~\.kube\config`.
2. **Tailscale admin console** (`deploy/k8s/README.md` § 2.1):
   - tag owners for `tag:k8s-operator`, `tag:k8s`, `tag:kepler`
   - Funnel allowed for `tag:kepler`
   - an ACL so only your devices reach `tag:kepler:443`, and no rule with `tag:kepler` as a source
   - an OAuth client (Devices Core + Auth Keys write, tag `tag:k8s-operator`)
3. **Install the Tailscale operator** with that OAuth client (`README.md` § 2.2), pasting the
   secret into the `helm` command yourself. The namespace must be `tailscale`.
4. ~~Pick the Postgres node~~: not needed. The lab runs Longhorn, so Postgres uses a
   replicated `longhorn` volume and is not pinned to a node.

### B. Claude, once A1 exists (only with `$env:KUBECONFIG = "$HOME\.kube\microk8s-lab"`)

Check `kubectl config current-context` names the lab before every session of commands. Then:

1. `microk8s enable dns helm3` (on a node). Storage is the cluster's existing Longhorn.
2. Build `kepler:latest` from `main`, `docker save`, `microk8s images import`.
3. ~~Set the Postgres node~~: done differently, `postgres.yaml` now uses Longhorn.
4. `kubectl apply -f deploy/k8s/namespace.yaml`; create `kepler-postgres` with a generated
   password (never printed to chat).

### C. Yours again

1. **`kepler-env` secret** from a cluster copy of Kepler's `.env` (`README.md` § 5):
   `DATABASE_URL=postgres://factory:<pw>@postgres.kepler.svc:5432/factory`,
   `MASTRACODE_PUBLIC_URL` and `WORKOS_REDIRECT_URI` on `https://kepler.<tailnet>.ts.net`, the
   **same** `FACTORY_CREDENTIAL_ENCRYPTION_KEY` if the old database is moved, `E2B_API_KEY`, and
   **no** `GITHUB_APP_PRIVATE_KEY` or `FACTORY_ALLOW_LOCAL_SANDBOX`.
2. **`kepler-github-app-key` secret** from the `.pem` file (`--from-file`), so its line breaks
   survive.

### D. Claude

1. `kubectl apply -k deploy/k8s`; wait for both rollouts; check both Ingresses got a `ts.net`
   address.
2. Run the checks in `README.md` § Checks: UI unreachable off the tailnet, webhook public and
   refusing unsigned requests, pod unable to reach `192.168.68.x`.

### E. Yours

1. Change the callback URLs: WorkOS redirect URI; GitHub App `kentonswf-factory` callback URL and
   webhook URL `https://kepler-hooks.<tailnet>.ts.net/web/github/webhook`; Linear OAuth callback.
2. Sign in at `https://kepler.<tailnet>.ts.net` from a tailnet device.
3. Install the `kentonswf-factory` GitHub App on the **Loops** repository only.
4. In Kepler: intake picks up `mastra:intake`; the Loops setup command is `npm ci --ignore-scripts`.
5. Review and merge PR #1 (with any node-name change from B3).

### F. First card

Start **#186**. Kepler drafts a plan in Planning (auto-approve is off): you approve it, it builds in
E2B, opens a PR on Loops, and the Loops factory verifies it. Loops `main` needs 1 approval and the
`gates` check; nothing merges without you.

## Decisions already made (don't reopen without a reason)

- Kepler builds; the Loops factory decides and verifies.
- FQ-174 groom is built by Kepler, not by the Loops factory.
- Kepler's sandbox is E2B. There is no Kubernetes sandbox provider in `@mastra/factory` 0.31.0
  (a custom `FactorySandbox` subclass would be needed), so agent sessions do **not** run in the lab
  cluster.
- The UI stays private to the tailnet; only the webhook path is public, on its own Funnel hostname.
- Plannotator is tabled. If it returns: attended spec review only, installed per project, never
  where a headless run could hit its approval hook.

## Rules that bind this work

- **Never apply to the AKS contexts.** Lab commands use only the lab kubeconfig.
- **No secrets in chat, commits or PRs.** You create every secret from files.
- **Never merge.** Kepler `main` and Loops `main` are both protected; you merge.
- **No Azure resources** from an agent: those are the `human-only` cards.
- **No ticket ids in Loops PR titles** (Linear automation moves held tickets).
- `gh`: the active account may be `StackBridgeAI`, which cannot see the Bristlecone repos. Use
  `gh auth token --user CSelvaraj2010` per command rather than switching accounts.

## Open questions

- **Where Cygnus's shared state lives** (Azure Blob, already built behind #200/#201, or something
  in the lab) and **where the Cygnus loop's own sandbox runs** (E2B, Managed Agents, or the lab
  cluster) are not decided. The cards in the table above are useful whichever way those go.
- Backups for the lab Postgres volume (`pg_dump` on a schedule, or a node-level backup).
- Image delivery is manual (`microk8s images import`). A registry and CI build can come later.
