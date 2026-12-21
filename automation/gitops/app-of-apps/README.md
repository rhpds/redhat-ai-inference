# App-of-apps layout

The former single `bootstrap-infra` Helm chart (74 resources under one ArgoCD
application — painful to debug) is split into six functional Helm charts wired
as an app-of-apps. The root application (named `bootstrap`) points at
`automation/gitops/app-of-apps/`; each file there is a child Application.

| Child app | Path | Wave | Resources | Function |
|-----------|------|------|-----------|----------|
| `rhai-operators` | `operators/` | 0 | 31 | Namespaces, catalog source, ICSP, OperatorGroups, Subscriptions, NFD ClusterPolicy |
| `rhai-rhoai` | `rhoai/` | 1 | 7 | DSCInitialization, DataScienceCluster, CheCluster, dashboard configs, rhods-admins group |
| `rhai-operator-configs` | `operator-configs/` | 2 | 4 | Kueue/LWS/JobSet operator configs + model-serving ClusterQueue |
| `rhai-maas` | `maas/` | 3 | 45 | Postgres DB, maas-default-gateway + status Job, MLflow, EvalHub (postgresql — separate `evalhub` DB created by the evalhub-db-init Job; sqlite was in-memory and dropped eval history), Kuadrant/Authorino, TelemetryPolicy, evalhub workspace-probe check (PostSync hook — restarts the evalhub pod if its cached MLflow workspace probe failed; the startup race breaks the dashboard eval flow), MaaS legacy Usage dashboard enablement (Config `usageMetricsDashboard` + MaasTenantConfig telemetry SSA partials, perses editor RoleBindings for the COO `authorize-cr-writes` admission gate, `rhods-admins` view ClusterRoleBinding for the usage tenancy gate, usage-metrics-hardening CronJob — TargetAllocator `secretNamespaces` + dashboard `namespace` variable) |
| `rhai-model-serving` | `model-serving/` | 4 | 9 | gpu-serving HardwareProfile, accelerator config, openshift-ai-inference gateway |
| `rhai-observability` | `observability/` | 5 | 2 | Perses datasource, network policy |
| `rhai-maas-tier` | `maas-tier/` | 6 | 2 | MaaS governance tier — lab-model subscription + authpolicy in `models-as-a-service` (Failed until Module 3, converges when the student's MaaSModelRef lands; learners have no RBAC to create here, so the tier is provisioned, never a learner step) |

Each child chart is a self-contained Helm chart (`Chart.yaml` + `values.yaml` +
`templates/`). Knobs live in each chart's `values.yaml` (operators: the catalog
fragment — `catalog.enabled: false` skips the ICSP + nightly CatalogSource and
`catalog.source` selects the CatalogSource the rhods-operator Subscription
resolves from, independently; rhoai: the lab admin user; maas: the dummy
postgres credentials).
Child apps are wave-ordered by the root: the root's sync waits for each child
to go Healthy before creating the next, preserving the former cross-chart
deployment order. Within a child app its own resource sync-waves apply.

## No explicit default values in child Application manifests

The child Application CRs here must not set default-valued fields explicitly —
no `selfHeal: false` under `syncPolicy.automated`, and no `group: ""` on
core-group `ignoreDifferences` entries (`group: apps` etc. is fine). The ArgoCD
application controller rewrites these objects with a typed Go struct whose
fields are `omitempty`, so every controller write strips `selfHeal: false` and
`group: ""` from the live objects (watch the child apps' `metadata.generation`
climb — it was 20–70 per half hour). The bootstrap parent then diffs its
children against Git, sees the fields missing, and shows OutOfSync forever
while every child is Synced/Healthy. This is upstream
[argo-cd#3815](https://github.com/argoproj/argo-cd/issues/3815), open since
v1.6 and still unfixed in OpenShift GitOps 1.18.6 (ArgoCD 3.x).

Omitting the fields is semantically identical: omitted `selfHeal` *is* false,
omitted `group` *is* the core group. Clicking Sync on bootstrap doesn't help —
the sync re-applies the fields and the controller strips them again.

## bootstrap-infra shim (ansible-created root apps)

The lab provisioning Ansible creates the root `bootstrap` Application pointing
at the former `automation/gitops/bootstrap-infra/` path. That path is now a
shim chart (`../bootstrap-infra/`) that renders one Application
(`rhai-app-of-apps`) pointing back at this directory — so an ansible-created
root works unchanged on fresh clusters:
`bootstrap` → `rhai-app-of-apps` → the seven child apps.
Clusters whose root app points directly at this path must not apply the shim
Application (two apps tracking the same child manifests would fight).

## Migration (one-time, ORDER MATTERS)

The root application currently has `prune: true` and points at
`automation/gitops/bootstrap-infra/`. Pointing it at `app-of-apps/` with prune
still on would prune all 74 tracked resources before the child apps recreate
them — a full environment rebuild (operators uninstall/reinstall, DSC
teardown). Follow this order:

1. **Disable prune on the root app** (one-time):
   `oc patch applications.argoproj.io bootstrap -n openshift-gitops --type merge -p '{"spec":{"syncPolicy":{"automated":{"prune":false}}}}'`
2. **Push this commit** (the new structure; `bootstrap-infra/` is removed).
3. **Point the root app at the app-of-apps path**:
   `oc patch applications.argoproj.io bootstrap -n openshift-gitops --type merge -p '{"spec":{"source":{"path":"automation/gitops/app-of-apps"}}}'`
   The sync creates the six child apps; with prune off nothing old is deleted.
   The children adopt the existing resources (identical specs — no churn).
4. **Wait for all six child apps to be Synced/Healthy**, then confirm each
   child app shows its resources (ArgoCD UI or
   `oc get applications.argoproj.io -n openshift-gitops`).
5. **Re-enable prune on the root app**:
   `oc patch applications.argoproj.io bootstrap -n openshift-gitops --type merge -p '{"spec":{"syncPolicy":{"automated":{"prune":true}}}}'`
   The root now tracks only the six child Applications — prune is safe.
6. Optionally delete the stale root-level `ignoreDifferences` (the two
   ConfigMap `/data` entries on `bootstrap`) — the children carry their own.

Notes:
- If a sync operation shows `Operation terminated`, it was superseded (e.g. by
  a repeated refresh annotation) or ArgoCD is waiting on operator Subscription
  health in an early wave — re-trigger with a single
  `argocd.argoproj.io/refresh=hard` annotation and let it run.
- The root app's sync hooks from the old chart (the gateway/maas status Jobs)
  live inside the child apps now; they re-run on each child app's sync.
