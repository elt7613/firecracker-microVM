.PHONY: setup local-up demo test test-all local-down typecheck

setup:                ## check KVM and fetch pinned assets, then build the rootfs
	bash scripts/setup.sh
	sudo bash scripts/build-rootfs.sh

local-up:             ## start two isolated workers and the control plane
	sudo -E bash scripts/local-up.sh

demo:                 ## run the connected-server migration demonstration
	npx tsx src/demo/run.ts

test:                 ## unit tests, plus integration tests when run as root
	npx vitest run

test-all:             ## include the integration tests that need root and KVM
	sudo -E npx vitest run

typecheck:
	npx tsc --noEmit

local-down:           ## remove processes, namespaces, interfaces and run/
	sudo bash scripts/local-down.sh
