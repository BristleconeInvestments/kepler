# Run Kepler on the MicroK8s lab cluster

Kepler's agent sessions run in E2B, so the cluster hosts only the Factory server and its
PostgreSQL database. The UI is reachable only from your tailnet. GitHub reaches one path, the
webhook, through Tailscale Funnel.

```
your browser ──tailnet──> kepler.<tailnet>.ts.net ──┐
GitHub ──internet──> kepler-hooks.<tailnet>.ts.net ─┤ (only /web/github/webhook)
                                                    v
                         namespace kepler: kepler (Deployment) ──> postgres (StatefulSet)
                                              │
                                              └──443──> E2B, GitHub, WorkOS, Linear, model API
```

Everything below runs **against the lab cluster only**. Keep its kubeconfig in its own file so a
command meant for the lab can never reach another cluster:

```powershell
microk8s config > $HOME\.kube\microk8s-lab      # run on a lab node, copy the file to your workstation
$env:KUBECONFIG = "$HOME\.kube\microk8s-lab"
kubectl config current-context                   # must name the lab cluster before you continue
```

## 1. Cluster add-ons (once)

On a lab node:

```sh
microk8s enable dns helm3
```

Calico, MicroK8s's default network plugin, enforces `networkpolicy.yaml`. Storage comes from
Longhorn (StorageClass `longhorn`), which the lab cluster already runs.

## 2. Tailscale operator (once)

1. In the Tailscale admin console:
   - Add tags to the policy file:
     ```json
     "tagOwners": {
       "tag:k8s-operator": [],
       "tag:k8s": ["tag:k8s-operator"],
       "tag:kepler": ["tag:k8s-operator"]
     }
     ```
   - Allow Funnel for `tag:kepler`:
     ```json
     "nodeAttrs": [{ "target": ["tag:kepler"], "attr": ["funnel"] }]
     ```
   - Only your devices may reach `tag:kepler`, and `tag:kepler` reaches no one:
     ```json
     { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:kepler:443"] }
     ```
     Add no rule with `tag:kepler` as a source.
   - Create an OAuth client with the **Devices Core** and **Auth Keys** write scopes, tagged
     `tag:k8s-operator`. Keep its ID and secret out of chat and git.
2. Install the operator:
   ```sh
   microk8s helm3 repo add tailscale https://pkgs.tailscale.com/helmcharts
   microk8s helm3 repo update
   microk8s helm3 upgrade --install tailscale-operator tailscale/tailscale-operator \
     --namespace tailscale --create-namespace \
     --set-string oauth.clientId="<id>" --set-string oauth.clientSecret="<secret>" --wait
   ```
   The namespace must be `tailscale`: `networkpolicy.yaml` admits Kepler traffic only from it.

## 3. Image

Build on any machine with Docker, then import into every node:

```sh
docker build -t kepler:latest .
docker save kepler:latest -o kepler.tar
microk8s images import < kepler.tar               # on a lab node; imports to all nodes
```

The Deployment uses `imagePullPolicy: Never`, so a node without the image fails to start the
pod instead of pulling something else. For a rebuild, import again and
`kubectl -n kepler rollout restart deployment/kepler`.

## 4. Postgres storage

Postgres keeps its data on a 10 GiB Longhorn volume, replicated across nodes, so the pod is not
pinned to a node. Replication is not a backup: take `pg_dump` backups or Longhorn snapshots,
since losing the volume loses the Factory's state.

## 5. Secrets

Never commit these. Create them from files on the workstation:

```powershell
kubectl apply -f namespace.yaml

# Postgres: generate a password once.
$pg = -join ((48..57 + 65..90 + 97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
kubectl -n kepler create secret generic kepler-postgres `
  --from-literal=POSTGRES_USER=factory --from-literal=POSTGRES_DB=factory `
  --from-literal=POSTGRES_PASSWORD=$pg

# Kepler: a copy of Kepler's .env edited for the cluster (see the table below).
kubectl -n kepler create secret generic kepler-env --from-env-file=C:\path\to\kepler-cluster.env

# The GitHub App private key, straight from the .pem file so its line breaks survive.
kubectl -n kepler create secret generic kepler-github-app-key `
  --from-file=GITHUB_APP_PRIVATE_KEY=$HOME\secrets\kentonswf-factory.2026-11-28.private-key.pem
```

Changes from the workstation `.env`:

| Variable | Cluster value |
|---|---|
| `DATABASE_URL` | `postgres://factory:<pg password>@postgres.kepler.svc:5432/factory` |
| `MASTRACODE_PUBLIC_URL` | `https://kepler.<tailnet>.ts.net` |
| `WORKOS_REDIRECT_URI` | `https://kepler.<tailnet>.ts.net/auth/callback` |
| `GITHUB_APP_PRIVATE_KEY` | **remove it from this file**: it comes from the `kepler-github-app-key` secret, which overrides it |
| `FACTORY_CREDENTIAL_ENCRYPTION_KEY` | unchanged if you move the database; anything stored is unreadable with a new key |
| `E2B_API_KEY` | unchanged |
| `FACTORY_ALLOW_LOCAL_SANDBOX` | **do not set**: the pod must never run agent commands itself |

## 6. Apply

```powershell
kubectl apply -k deploy/k8s
kubectl -n kepler rollout status statefulset/postgres
kubectl -n kepler rollout status deployment/kepler
kubectl -n kepler get ingress                     # both Ingresses show a ts.net address
```

## 7. Point the callbacks at the new address

| Where | Setting |
|---|---|
| WorkOS dashboard | redirect URI `https://kepler.<tailnet>.ts.net/auth/callback` |
| GitHub App `kentonswf-factory` | callback URL on `https://kepler.<tailnet>.ts.net`; webhook URL `https://kepler-hooks.<tailnet>.ts.net/web/github/webhook` |
| Linear OAuth app | callback `https://kepler.<tailnet>.ts.net/auth/linear/callback` |

Then open `https://kepler.<tailnet>.ts.net` from a tailnet device and sign in. Stop any Kepler
running on a workstation, so two servers never work the same queue.

## Checks

```powershell
# The UI is not public: from a machine off the tailnet this must fail.
curl.exe -sS -o NUL -w "%{http_code}" https://kepler.<tailnet>.ts.net/
# The webhook is public and refuses unsigned requests.
curl.exe -sS -o NUL -w "%{http_code}" -X POST https://kepler-hooks.<tailnet>.ts.net/web/github/webhook
# The pod cannot reach the lab LAN (expect a timeout).
kubectl -n kepler exec deploy/kepler -- node -e "fetch('http://192.168.68.1').then(()=>console.log('REACHED'),e=>console.log('blocked:',e.cause?.code??e.message))"
```
