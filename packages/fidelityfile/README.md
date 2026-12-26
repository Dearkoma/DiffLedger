# fidelityfile

Verifiable fidelity reports for data conversions.

## Commands

```bash
node src/cli/index.ts build-json-csv --input fixtures/json-csv-input.json --profile fixtures/json-csv-profile.json --output out.csv --report report.json
node src/cli/index.ts verify-json-csv --input fixtures/json-csv-input.json --profile fixtures/json-csv-profile.json --output out.csv --report report.json
npm test
```

## Built-in formats

- JSON and JSONL to CSV
- vCard and iCalendar to JSON
- Markdown and HTML to JSON

Reports bind exact input/output SHA-256 hashes, mapping profile, per-property fidelity events, coverage, and round-trip status. Unknown and uncovered content is never reported as preserved.
