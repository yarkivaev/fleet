#!/bin/bash
# Standalone API server only. No kubelet, controller manager or external kubeconfig.
set -euo pipefail
: "${KUBEBUILDER_ASSETS:?Set KUBEBUILDER_ASSETS to the directory with envtest binaries}"
assets=$KUBEBUILDER_ASSETS
umask 077
d=$(mktemp -d)
cleanup() {
    for pid in ${api:-} ${db:-}; do kill "$pid" 2>/dev/null || true; wait "$pid" || true; done
    wait || true
    rm -rf "$d"
}
trap cleanup EXIT
mkdir "$d/sa"
openssl genrsa -out "$d/key.pem" 2048 2>/dev/null
token=$(openssl rand -hex 32)
printf '%s,admin,1,system:masters\n' "$token" > "$d/users.csv"
port=$((20000 + RANDOM))
url=http://127.0.0.1:$port
peer=http://127.0.0.1:$((port+1))
server=https://127.0.0.1:$((port+2))
"$assets/etcd" --data-dir "$d/data" --listen-client-urls "$url" --advertise-client-urls "$url" \
    --listen-peer-urls "$peer" --initial-advertise-peer-urls "$peer" --initial-cluster "default=$peer" >"$d/db.log" 2>&1 &
db=$!
for i in {1..100}; do
    kill -0 "$db" || { tail "$d/db.log"; exit 1; }
    if curl -fs "$url/health" >/dev/null; then break; fi
    sleep 0.2
done
"$assets/kube-apiserver" --etcd-servers="$url" --bind-address=127.0.0.1 --advertise-address=127.0.0.1 \
    --secure-port="$((port+2))" --cert-dir="$d/certs" --authorization-mode=RBAC \
    --service-account-issuer=https://localhost --service-account-key-file="$d/key.pem" \
    --service-account-signing-key-file="$d/key.pem" --token-auth-file="$d/users.csv" \
    --service-cluster-ip-range=10.96.0.0/16 >"$d/api.log" 2>&1 &
api=$!
k() {
    "$assets/kubectl" --kubeconfig=/dev/null --server="$server" --certificate-authority="$d/certs/apiserver.crt" --token="$token" "$@"
}
for i in {1..100}; do
    kill -0 "$api" || { tail "$d/api.log"; exit 1; }
    if k get --raw=/readyz >/dev/null 2>&1; then break; fi
    sleep 0.2
done
install_agent() {
    node src/cli.js install examples/cluster.json examples/target.json | k apply --server-side --force-conflicts -f -
}
install_agent
k create token fleet-agent -n fleet-system > "$d/sa/token"
cp "$d/certs/apiserver.crt" "$d/sa/ca.crt"
mark_ready() {
    generation=$(k get deployment fleet-agent -n fleet-system -o jsonpath='{.metadata.generation}')
    k patch -n fleet-system deployment fleet-agent --subresource=status --type=merge \
        -p "{\"status\":{\"observedGeneration\":$generation,\"replicas\":1,\"updatedReplicas\":1,\"readyReplicas\":1,\"availableReplicas\":1}}"
}
tick() { node test/pass.mjs "$d/sa" "$server" "$@"; }
mark_ready
tick Updating Ready
k patch configmap greeting --type=merge -p '{"data":{"message":"drift","other":"keep"}}'
tick Updating Ready
test "$(k get configmap greeting -o jsonpath='{.data.message}:{.data.other}')" = 'Hello from Fleet:keep'
k patch role fleet-agent-fleet-system -n default --type=json -p '[{"op":"remove","path":"/rules/1"}]'
tick InsufficientPermissions
install_agent
tick Ready
node src/cli.js release "node@sha256:$(openssl rand -hex 32)" > "$d/release.json"
node -e 'console.log(JSON.stringify({...require("./examples/target.json"),agent:require(process.argv[1])}))' "$d/release.json" > "$d/next.json"
node src/cli.js desired examples/cluster.json "$d/next.json" | k apply --server-side --force-conflicts -f -
tick Updating Waiting
test "$(k get deployment fleet-agent -n fleet-system -o jsonpath='{.spec.template.spec.containers[0].image}')" = "$(node -p 'require(process.argv[1]).image' "$d/release.json")"
mark_ready
tick Ready
TEST_ETCD_URL=$url make test-etcd
