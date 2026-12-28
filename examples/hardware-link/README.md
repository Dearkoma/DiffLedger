# hardware-link example

`project/` is a sample project that a hardware call record points at. Create a call record whose `cwd` is this project directory (or use any real agent-hw-monitor call record), then trigger one explicit analysis from that record:

```bash
node src/cli/index.ts run-linked --record <call-record.json> --scenario scenario.json --data-dir <workbench-data-dir>
```

The scenario path is resolved relative to the call record's project directory. The report written under `<workbench-data-dir>/reports` contains a `hardwareLink` field with the originating call ID, record path and project hash; the link file under `<workbench-data-dir>/hardware-links` points back to the report ID and hash. Failures update only the link status to `error` and never modify the original call record.
