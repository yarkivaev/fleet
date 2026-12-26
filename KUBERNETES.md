# Kubernetes agent

Run one Fleet Deployment per cluster. An installation owns a dedicated namespace
and has an explicit list of named objects in other namespaces. An independent
cluster reads a local Secret. Several clusters can instead share an external
etcd gateway and coordinate changes through a lease.

## Install on a test cluster

Install with `npm install github:yarkivaev/fleet` and use `npx fleet` in the
project. The following commands assume a clone, Node.js 22+, kubectl and a
context explicitly chosen by the operator. Change the context name before use.

```sh
CTX=my-test-cluster
node src/cli.js permissions examples/cluster.json
node src/cli.js install examples/cluster.json examples/target.json |
  kubectl --context "$CTX" apply --server-side -f -
kubectl --context "$CTX" -n fleet-system rollout status deployment/fleet-agent
node src/cli.js status examples/cluster.json "$CTX"
kubectl --context "$CTX" -n default get configmap greeting -o yaml
```

The [installation policy](examples/cluster.json) names the agent, its namespace
and the allowed resources. Create target namespaces before installation. The
[desired state](examples/target.json) contains Kubernetes manifests. Change the
greeting, then publish only the new target.

```sh
node src/cli.js desired examples/cluster.json examples/target.json |
  kubectl --context "$CTX" apply --server-side -f -
```

Installation renders a List with a Namespace, ServiceAccount, Roles,
RoleBindings, immutable settings and code, and a single Recreate Deployment.
Local mode also creates fleet-desired and fleet-report. Use install only for
bootstrap. Reapplying the entire installation can reset an updated agent and
replace its target. No registry build is necessary. The default runtime is
node:22-alpine. Set image to a trusted, digest-pinned Node.js 22+ image
with node on PATH for production. The process runs as UID 1000.

## Resource contract

| API | Resources | Completion |
| --- | --- | --- |
| apps/v1 | Deployment, StatefulSet, DaemonSet | Observed generation and rollout counters, including revision checks for StatefulSet |
| v1 | ConfigMap, Secret, Service | Declared fields match server dry-run |
| v1 | PersistentVolumeClaim | Bound |

Order prerequisites before workloads. A pending PVC permits inspection of
later consumers so WaitForFirstConsumer can bind. A normal rolling update
must complete before the next workload changes. A paused or partitioned
rollout can stay Waiting. Service readiness covers its declaration only.
Use Secret data in base64. Do not include status or generated metadata.
Names, namespace, kind and apiVersion must match the allow list exactly.

Each pass compares live state with server-side apply dry-run. Fleet takes
ownership of declared fields with force=true and checks resourceVersion on
writes. Keep other managers off those fields. Omission of a field previously
owned by Fleet can remove it. Removing an entire manifest relinquishes control
and leaves the object in place. There is no automatic deletion, PVC recreation
or migration. Missing objects require explicit create permission in policy.
Use only manifests you would allow the publisher to apply directly.

## Permissions and trust

Every pass checks the installed policy with SelfSubjectAccessReview, including
get and patch on the agent Deployment. Missing permissions produce
InsufficientPermissions with the first denied verb and resource, even when
nothing has drifted. A successful review does not guarantee admission.
A failed API call reports Error when the report channel is available.
If reading the desired state or writing reports fails, the last heartbeat
expires. Check logs, credentials and bindings when status becomes Offline.
The Pod readiness probe tracks access to storage. Use Fleet status for
convergence.

Get and patch grants on application objects are scoped by resourceNames.
Kubernetes create applies to the entire kind in the namespace. Enable create
only in namespaces where this is acceptable. The agent can get and create
ConfigMaps in its private namespace for code delivery. The installer needs
permission to grant the rendered rules. An administrator must repair revoked
roles or expand the installation policy. The agent cannot grant itself RBAC.

Protect publish access like code deployment access. A publisher can replace
the agent and control workloads within its scope. Workload edits can expose
mounted credentials and service accounts. Use dedicated namespaces, admission
policies and trusted writers. Use encryption at rest for Secrets and protect
rendered files. In shared mode all readers of the desired key can read all
targets. Avoid publishing sensitive data there.

## Upgrade and recovery

Use the candidate package's CLI to generate a release. Supply the actual
digest of a compatible Node runtime. The release includes executable files,
their SHA-256 digest and the runtime reference. The digest detects corruption.
Authenticate the publisher separately. Keep the previous target and agent
release for rollback.

```sh
node src/cli.js release "$PINNED_NODE_IMAGE" > release.json
jq --slurpfile release release.json '.agent=$release[0]' examples/target.json > next.json
node src/cli.js desired examples/cluster.json next.json |
  kubectl --context "$CTX" apply --server-side -f -
node src/cli.js status examples/cluster.json "$CTX"
```

The existing agent stages an immutable ConfigMap, verifies any name collision
and patches its own image and volume in one version-guarded request.
The replacement reads the same target and waits for the new Deployment
generation. Recreate introduces a gap in reconciliation. No workstation
needs to remain connected after publication. Keep the agent section in
subsequent targets to continue enforcing that version.

Republish the last good target to roll back. If the new Pod cannot start,
restore the previous target first, then run
`kubectl --context "$CTX" -n fleet-system rollout undo deployment/fleet-agent`.
Retain old code ConfigMaps while any rollback depends on them. Removing the
agent section alone leaves the current agent in place.

## Coordinate multiple clusters

Add an etcd object to each cluster policy with the same HTTPS endpoint and
prefix. Use distinct node IDs and separate client identities.

```json
{ "endpoint": "https://gateway.example.org:2379", "prefix": "/teams/demo/" }
```

Precreate the agent namespace and Secret fleet-etcd containing ca.crt,
tls.crt and tls.key for mutual TLS. Render install with the config alone.
The gateway must support the etcd v3 JSON API and authorize the client
identity. Give agents read access to desired, read/write access to turn
and their own report, and lease grants. A publisher needs read/write on
desired. Observers need read access to the prefix.

```sh
export FLEET_TLS_DIR=/path/to/publisher-credentials
jq '{west: .}' examples/target.json > nodes.json
node src/cli.js publish cluster.json nodes.json initial
node src/cli.js status cluster.json
```

Status requires observer access. Publication replaces the entire map. Include
every managed cluster and optionally pass the previous revision instead of
initial. Each agent validates its local policy. The shared document limit is
1 MB including any agent bundles. See [coordination limits](README.md#coordination-and-limits).

## Tests

Run make test-fast for offline checks. For an isolated API and etcd test,
point KUBEBUILDER_ASSETS at a directory containing envtest kube-apiserver,
etcd and kubectl, then run make test-api. The test supplies rollout status
because envtest has no workload controllers. The hosted cluster test checks
the running Pod replacement.

## Add an application during bootstrap

For an example with a second object, prepare both files before the initial
installation. This grants creation of Deployments in the default namespace.
Use a dedicated application namespace outside a disposable cluster.

```sh
jq --slurpfile app examples/workload.json '.allow += [($app[0] | del(.spec) | .create=true)]' examples/cluster.json > policy.json
jq --slurpfile app examples/workload.json '.resources += $app' examples/target.json > target.json
node src/cli.js install policy.json target.json | kubectl --context "$CTX" apply --server-side -f -
```
