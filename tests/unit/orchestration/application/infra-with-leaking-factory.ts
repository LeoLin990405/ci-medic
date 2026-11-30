// Store stand-in for the start-up test, published on the entry the composition root reads it from
// (`src/infra/index.ts`, C2-FACT-01). The thrown text includes the env secret on purpose.
export * from "../../../../src/infra/index.js";

export const EventStoreFactory = {
  create(): never {
    throw new Error(`NotImplemented: store ${process.env["OPENAI_API_KEY"] ?? ""}`);
  },
};
