export type EventKind = 'preserved' | 'removed' | 'degraded' | 'flattened' | 'approximated' | 'opaque' | 'unknown';

export type ValueType = 'string' | 'number' | 'boolean' | 'json';

export type MappingRule = {
  source: string;
  disposition: EventKind;
  target?: string;
  valueType?: ValueType;
  detail?: string;
};

export type MappingProfile = {
  schemaVersion: 1;
  id: string;
  sourceFormat: string;
  targetFormat: string;
  version: string;
  rules: MappingRule[];
};

export type FidelityEvent = {
  source: string;
  kind: EventKind;
  target?: string;
  detail?: string;
  step?: string;
};

export type RoundTrip = {
  status: 'verified' | 'unsupported' | 'unverified';
  detail?: string;
};

export type FidelityReportInput = {
  schemaVersion: 1;
  reportId: string;
  createdAt: string;
  converter: { name: string; version: string };
  profile: MappingProfile;
  input: { sha256: string; size: number };
  output: { sha256: string; size: number };
  coverage: { checked: string[]; unchecked: string[] };
  events: FidelityEvent[];
  roundTrip: RoundTrip;
};

export type FidelityReport = FidelityReportInput & {
  integrity: { algorithm: 'sha256'; reportHash: string };
};
