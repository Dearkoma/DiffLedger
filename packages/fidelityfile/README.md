# fidelityfile

Verifiable fidelity reports for data conversions.

## Built-in formats

- JSON and JSONL to CSV
- vCard and iCalendar to JSON
- Markdown and HTML to JSON

Reports bind exact input/output SHA-256 hashes, mapping profile, per-property fidelity events, coverage, and round-trip status. Unknown and uncovered content is never reported as preserved. Multi-step conversion chains preserve every step's events and unknown items with a `step` label and never emit a semantic-loss percentage.

## Commands

Run these from `packages/fidelityfile`. Every command below is executed as-is by the test suite.

```bash
node src/cli/index.ts build-json-csv --input fixtures/json-csv-input.json --profile fixtures/json-csv-profile.json --output out/json.csv --report out/json-report.json
node src/cli/index.ts verify-json-csv --input fixtures/json-csv-input.json --profile fixtures/json-csv-profile.json --output out/json.csv --report out/json-report.json
node src/cli/index.ts build-jsonl-csv --input fixtures/jsonl-csv-input.jsonl --profile fixtures/jsonl-csv-profile.json --output out/jsonl.csv --report out/jsonl-report.json
node src/cli/index.ts verify-jsonl-csv --input fixtures/jsonl-csv-input.jsonl --profile fixtures/jsonl-csv-profile.json --output out/jsonl.csv --report out/jsonl-report.json
node src/cli/index.ts build-vcard-json --input fixtures/sample.vcf --profile fixtures/vcard-profile.json --output out/vcard.json --report out/vcard-report.json
node src/cli/index.ts verify-vcard-json --input fixtures/sample.vcf --profile fixtures/vcard-profile.json --output out/vcard.json --report out/vcard-report.json
node src/cli/index.ts build-icalendar-json --input fixtures/sample.ics --profile fixtures/icalendar-profile.json --output out/ical.json --report out/ical-report.json
node src/cli/index.ts verify-icalendar-json --input fixtures/sample.ics --profile fixtures/icalendar-profile.json --output out/ical.json --report out/ical-report.json
node src/cli/index.ts build-markdown-json --input fixtures/sample.md --profile fixtures/markdown-profile.json --output out/markdown.json --report out/markdown-report.json
node src/cli/index.ts verify-markdown-json --input fixtures/sample.md --profile fixtures/markdown-profile.json --output out/markdown.json --report out/markdown-report.json
node src/cli/index.ts build-html-json --input fixtures/sample.html --profile fixtures/html-profile.json --output out/html.json --report out/html-report.json
node src/cli/index.ts verify-html-json --input fixtures/sample.html --profile fixtures/html-profile.json --output out/html.json --report out/html-report.json
node src/cli/index.ts summary --report out/html-report.json
```

Type checking and tests use `typecheck`, `test` and `build` scripts in this package. The CLI verify commands print a human summary derived from the same report: coverage counts, unknown event count and round-trip status, with no semantic-loss percentage.

## YAML boundary

OpenAPI YAML import (in the root ImpactDiff CLI) uses a self-contained subset parser: block mappings and sequences, quoted/plain scalars, booleans/null/numbers, and JSON-compatible inline flow values. Anchors, aliases, multi-line scalars and inline comments are intentionally unsupported and rejected.
