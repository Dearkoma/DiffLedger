# ImpactDiff

Single-version behavior and performance evidence with historical report comparison. Fidelityfile is included as an independent package.

## Requirements

- Node.js 24+
- Python 3.11+, Java 21+, Go 1.24+ for the corresponding library adapters
- Docker + Docker Compose for compose analysis
- kubectl + a Kubernetes cluster (kind is used in CI) for Kubernetes analysis

## Local CI

```bash
npm ci
npm run ci
```

`npm run ci` runs dependency ADR checks, TypeScript checks, core tests, Fidelityfile tests, both package builds.

Progress:

```bash
npm run progress
```

## ImpactDiff commands

```bash
# Compare two stored immutable reports (no target runtime required)
node src/cli/index.ts compare --baseline fixtures/reports/baseline.json --current fixtures/reports/current.json --json

# Import HTTP workloads
node src/cli/index.ts import-openapi --input fixtures/http/openapi.json --output scenarios.json
node src/cli/index.ts import-har --input fixtures/http/traffic.har --output scenarios.json

# Run the current version
node src/cli/index.ts run-http --scenario fixtures/http/scenarios.json --base-url http://127.0.0.1:18081 --command "node examples/http-service/server.ts" --out report.json
node src/cli/index.ts run-cli --scenario fixtures/cli/scenarios.json --out report.json
node src/cli/index.ts run-library --language node --scenario fixtures/library/node.json --out report.json
```

Library languages: `node`, `python`, `java`, `go`.

## Fidelityfile

See `packages/fidelityfile/README.md`.

## Verification matrix

- Core tests: JSON/OpenAPI/HAR, HTTP, CLI, Node/Python/Java/Go libraries, report statistics and tamper detection
- Fidelityfile: JSON/CSV, JSONL, vCard/iCalendar, Markdown/HTML, tamper and omission detection
- Compose: real two-service Docker Compose run in CI
- Kubernetes: real kind cluster run in CI
- Report-only: pure Node container with no target runtimes
