# Fleet

Fleet continuously reconciles a set of nodes with a published JSON document.
Each agent inspects local state and proposes one change per pass. A shared
lease coordinates changes across nodes. The application supplies the meaning
of a target, the safety checks and the operations that change local state.

Node.js 22+, ES modules, no runtime dependencies.

```sh
npm install github:yarkivaev/fleet
```

## Kubernetes

[Install the agent and publish your first target](KUBERNETES.md). The built-in
adapter manages workloads, Services, ConfigMaps, Secrets and persistent volume
claims. It checks RBAC before reporting Ready and can replace its own code
and runtime. Use an independent local target or coordinate clusters via etcd.

## One process

```js
import { memoryStore, reconcile, status } from '@yarkivaev/fleet';

const store = memoryStore();
await store.publish({ east: { replicas: 3 } }, 'initial');

let replicas = 1;
const adapter = {
    inspect(target) {
        return replicas === target.replicas ? null : { size: target.replicas };
    },
    safe(action) {
        return Number.isInteger(action.size) && action.size > 0;
    },
    apply(action) {
        replicas = action.size;
    }
};

await reconcile('east', store, adapter); // Updating
await reconcile('east', store, adapter); // Ready after observing the change
console.table(status(await store.read()));
```

Use the in-memory store for simulations and tests. For independent processes,
connect every agent and publisher to the same etcd cluster and prefix.

## Try two agents

Use a disposable local etcd v3 JSON gateway on 127.0.0.1:2379. To change
the port, export TEST_ETCD_URL in all terminals. Run these commands from a
clone in three terminals. The example overwrites east.txt and west.txt in
the current directory.

```sh
# Terminal 1
node examples/files.js agent east
# Terminal 2
node examples/files.js agent west
# Terminal 3
node examples/files.js publish hello
node examples/files.js status
echo drift > east.txt
# After the next reconciliation, east.txt contains hello again.
```

## Publish and observe

`store.publish(nodes, expected)` replaces the entire target map and returns
its revision. Pass `'initial'` for first publication or the previous revision
to reject unexpected changes. Identical content is idempotent. Object key
order affects the digest. Even without an expected revision, a concurrent
write between read and commit rejects publication. Removing a node stops
management without deleting its resources. Publish an explicit removal
target and observe completion first if cleanup is required.

`status(await store.read(), { ttl: 60000 })` returns one row per desired node.
Offline means a missing or expired heartbeat. Pending can mean a new generation
or a different owner. Ready means the agent observed convergence for this
publication. The applied digest alone cannot distinguish a rollback from
the original publication. Clocks should be synchronized.

## Adapter contract

`run(node, store, adapter, { signal, interval, onError })` runs sequential
passes, waiting 10,000 ms by default between passes. Aborting stops future
passes. Supply an async error handler to retry after failures. Without it,
the loop rejects. All adapter methods may be async.

| Method | Responsibility |
| --- | --- |
| inspect(target, context) | Read live state every time. Return null when ready, { wait: true } for work in progress, or an action object. |
| safe(action, context) | Optional. Return true to allow a change. Any other return value blocks it. |
| apply(action, context) | Perform one idempotent change. Check the observed resource version before writing. |

Context contains node, revision and generation. Apply also receives a decimal
string token identifying the successful claim. Compare tokens as integers.
An action is local to the agent. Reports contain phase and revision metadata.
Handle error details locally.

## Coordination and limits

```js
import { etcdStore } from '@yarkivaev/fleet/etcd';

const store = etcdStore(call, { prefix: '/my-service/', leaseSeconds: 180 });
```

Provide an authenticated `call(path, body)` that posts JSON to the etcd v3
gateway, rejects transport and gateway errors and returns parsed JSON.
Preserve 64-bit IDs as strings. See [the local example](examples/files.js).
Use TLS, bounded request times and scoped credentials for deployments.
Publishers write desired, agents write turn and their own reports and grant
leases, and observers read the prefix. Treat all agents sharing a turn as
trusted peers. Targets are stored in plaintext and limited to 1 MB per map.
Retired nodes' reports remain until explicitly cleaned up.

Run one agent per node ID. A transaction checks the desired generation and
previous turn before recording Updating and granting ownership together.
A stale observation returns Conflict. Waiting renews an existing turn.
Ready releases it. Lost agents stop renewing and the lease expires.
Repeated errors can delay progress. There is no fairness guarantee.

A lease cannot cancel an external operation. A delayed agent can resume
after expiry or a new publication. Bound operations well below the lease
duration and enforce fencing at the resource where stale writes matter.
Use a shared fencing authority for cross-node invariants. Fleet alone
cannot guarantee exactly-once effects or prevent overlapping external work
during partitions.

## Verification

```sh
make test-fast
TEST_ETCD_URL=http://127.0.0.1:2379 make test-etcd
```

The second command needs a disposable server. Tests write to unique prefixes
and leave their records there.
