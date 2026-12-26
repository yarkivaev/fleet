.PHONY: test-fast test-etcd
test-fast:
	node --test test/core.test.js
	node examples/replicas.js

test-etcd:
	node --test test/etcd.test.js
