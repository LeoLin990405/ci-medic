// The few globals the repository's `src/types/node-shim.d.ts` does not declare but the evaluation
// harness needs. The repository pins no `@types/node`, so the harness declares what it uses.

interface ImportMeta {
  url: string;
}

declare const Buffer: {
  byteLength(input: string, encoding: string): number;
};
