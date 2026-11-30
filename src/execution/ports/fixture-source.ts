// Dependency-inversion port for fixture base materialization (design D-11, D0 Q-C6-D-06).
// Allows execution to obtain a verified base repo without importing intake directly when composed via src/main.ts.

export interface MaterializedBase {
  readonly path: string;
  readonly baseCommit: string;
  readonly baseTree: string;
  dispose(): Promise<void>;
}

export interface FixtureSource {
  materializeBase(fixture: string, scenario: string): Promise<MaterializedBase>;
}
