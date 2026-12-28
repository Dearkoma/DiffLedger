# DiffLedger

Single-version behavior and performance evidence with historical report comparison. Fidelityfile is included as an independent package under `packages/fidelityfile`.

## Requirements

- Node.js 24+
- Python 3.11+, Java 21+, Go 1.24+ for the corresponding library adapters
- Docker + Docker Compose for Compose analysis
- `kubectl` + a Kubernetes cluster (kind is used in CI) for Kubernetes analysis
- A Chromium-compatible browser (Chrome, Edge or Chromium) for the real desktop browser smoke test (`npm run test:desktop`); the desktop entry itself opens the system default browser per `.docs/adr/0006-桌面工作台采用本地Web界面.md`

## Local verification

```bash
npm ci
npm run ci
npm run progress
```

`npm run ci` runs dependency ADR checks, TypeScript checks, core tests (including desktop browser smoke, no-upload guard and end-to-end consistency), Fidelityfile tests and both package builds.

Additional real checks:

```bash
npm run test:e2e
npm run test:desktop
npm run test:no-upload
npm --prefix packages/fidelityfile test
node scripts/verify-compose.ts
node scripts/verify-kubernetes.ts
```

See `.docs/验收矩阵.md` for the mapping from every design acceptance item to tests/scripts/CI jobs.

## DiffLedger commands

Reports are immutable: choose a fresh `--out` path for every run; writing to an existing report path is rejected.

```bash
# Compare two stored immutable reports (no target runtime required)
node src/cli/index.ts compare --baseline fixtures/reports/baseline.json --current fixtures/reports/current.json --json

# Verify report structure/hash and, when evidence files are bound, their contents
node src/cli/index.ts verify --report fixtures/reports/baseline.json
node src/cli/index.ts verify --report report.json --evidence artifact.txt=path/to/artifact.txt

# Render the human summary derived from the same report
node src/cli/index.ts render --report fixtures/reports/baseline.json

# Import HTTP workloads
node src/cli/index.ts import-openapi --input fixtures/http/openapi.json --output scenarios.json
node src/cli/index.ts import-har --input fixtures/http/traffic.har --output scenarios.json

# Run the current version
node src/cli/index.ts run-http --scenario fixtures/http/scenarios.json --base-url http://127.0.0.1:18081 --command "node examples/http-service/server.ts" --out out/http-report.json
node src/cli/index.ts run-cli --scenario fixtures/cli/scenarios.json --out out/cli-report.json
node src/cli/index.ts run-library --language node --scenario fixtures/library/node.json --out out/library-node-report.json
```

Library languages: `node`, `python`, `java`, `go`.

### Compose

```bash
node src/cli/index.ts run-compose \
  --scenario fixtures/compose/scenarios.json \
  --compose-file examples/compose-shop/docker-compose.yml \
  --services web=http://127.0.0.1:18081,api=http://127.0.0.1:18082 \
  --variant baseline --warmup 0 --samples 2 \
  --out out/compose-report.json
```

Use `--no-metrics` to run without container CPU/memory sampling (reported as explicit `metric-unavailable` gaps). `scripts/verify-compose.ts` runs the real two-service example through Docker, checks behavior differences, resource series, missing disk/network gaps, observation evidence, disabled metrics, workbench submission and residual container cleanup.

### Kubernetes

```bash
node src/cli/index.ts run-kubernetes \
  --scenario fixtures/kubernetes/scenarios.json \
  --manifest examples/kubernetes-shop/baseline.yaml \
  --services web,api --warmup 0 --samples 2 \
  --out out/kubernetes-report.json
```

Scenarios declare per-service `port` and `readyPath`; the runner uses `kubectl port-forward` and never hardcodes a Pod, port or readiness path. `scripts/verify-kubernetes.ts` builds the example images, loads them into a kind cluster, runs the web/api workloads plus the non-Node Python workload on port 8080, checks missing-metric/observation gaps, workbench submission and residual cleanup.

### Hardware link

```bash
# Trigger one explicit analysis from an agent-hw-monitor call record file
node src/cli/index.ts run-linked \
  --record path/to/call-record.json \
  --scenario scenario.json \
  --data-dir path/to/workbench-data \
  --json
```

`scenario.json` is resolved relative to the call record's project `cwd`. The new report contains `hardwareLink` (`callId`, `recordPath`, `projectHash`); the link file under `<data-dir>/hardware-links/<callId>.json` records `running`, then `done` with report ID/path/hash or `error`. Failures never modify the original call record. From the `agent-hw-monitor` repository, `agent-hw-monitor diffledger-link --call <id> --diffledger <diffledger root> --scenario <file>` triggers the same flow and `agent-hw-monitor report --call <id> [--link-dir <dir>]` displays the linked report. See `examples/hardware-link/`.

## Workbench and desktop entry

```bash
# Start the local workbench and open it in the system default browser
node apps/desktop/main.ts

# Start without opening a browser and choose a data directory/port
node apps/desktop/main.ts --data-dir out/workbench-data --port 0 --no-open
```

The entry prints `DiffLedger Workbench: http://127.0.0.1:<port>`. It serves only on loopback. Data is stored under the chosen data directory (`~/.diffledger/workbench` by default):

- `reports/` immutable run reports
- `fidelity/` Fidelityfile reports (including schema v2 chains)
- `hardware-links/` hardware call link records
- `scenarios/` submitted scenario snapshots

The page and API (`/api/run`, `/api/run/status`, `/api/run/stop`, `/api/evidence`, `/api/evidence/{behavior,performance,comparability,coverage-gaps,fidelity}`, `/api/reports`, `/api/fidelity`, `/api/hardware-links`) read the same immutable evidence model. Runs in progress are marked incomplete (`viewState: "incomplete"`, `completed: false`) and only completed, validated reports appear as final evidence. Supported runners: HTTP, CLI, library (`node`/`python`/`java`/`go`), Compose and Kubernetes.

## Fidelityfile

Fidelityfile builds verifiable fidelity reports for JSON/JSONL→CSV and vCard/iCalendar/Markdown/HTML→JSON, with round-trip verification, multi-step chains, and a human summary that shows coverage, unknown count and round-trip status without a semantic-loss percentage. Full commands are in `packages/fidelityfile/README.md` (every command there is executed verbatim by the test suite).

## Real limitations

- **OpenAPI YAML** uses a self-contained subset parser: block mappings/sequences, quoted/plain scalars, booleans/null/numbers and JSON-compatible flow values. Anchors, aliases, multi-line scalars and comments are rejected; no third-party YAML parser is used.
- **Compose** requires a reachable Docker daemon and Compose v2. Linux runners inject a temporary Compose override mapping `host.docker.internal` to `host-gateway` for observation; desktop Docker uses `host.docker.internal` directly. Per-service disk and network metrics are not exposed and are reported as `metric-unavailable` gaps.
- **Kubernetes** requires a current kubectl context and cluster access. Workloads must report observation events to the host gateway URL supplied by the runner (`host.docker.internal` on desktop Docker, the kind network gateway on Linux); uninstrumented workloads produce explicit `observation-unavailable` gaps. Per-service disk/network metrics and unavailable `kubectl top` values are coverage gaps, never zero.
- **Library adapters** require the matching local toolchain; Java and Go compile once per run and reuse the compiled artifact. Only boundary-visible values/errors and returned side effects are observed; unobserved internal calls/SQL are explicit gaps.
- **HTTP/CLI** timeouts or transport failures produce explicit `unknown` observations; non-idempotent methods replayed multiple times record a `replay-risk` coverage gap.
- **Reports** are immutable once written; corrected evidence must be a new report (correction relation uses run report `schemaVersion: 2`). Structured evidence bindings only verify when supplied via `verify --evidence <key>=<file>`.
- **Fidelityfile** is scoped to declared mapping profiles and built-in parsers, not exhaustive format semantics; unknown/unchecked content stays unknown and no overall semantic-loss percentage is produced.
- **No upload**: local flows make loopback requests only; `test/no-upload` installs an egress guard and CI repeats it in a loopback-only network namespace. There is no cloud export action.
