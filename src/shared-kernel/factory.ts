export interface FieldError {
  path: string;
}

export interface Created<T> {
  port: T;
  /** Runs after `create`. Factories that need no init omit it. */
  start?: () => void | Promise<void>;
  dispose?: () => void | Promise<void>;
}

export interface Registration<T = unknown> {
  validate: (config: unknown) => FieldError[];
  create: (config: unknown) => Created<T>;
  exampleConfig?: () => unknown;
}

export interface Factory<T = unknown> {
  register(kind: string, registration: Registration<T>): void;
  kinds(): string[];
  exampleConfig(kind: string): unknown;
  create(kind: string, config: unknown): Created<T>;
}

interface Coded extends Error {
  code: string;
}

function coded(code: string, detail: string): Coded {
  const error = new Error(detail.length > 0 ? `${code} ${detail}` : code) as Coded;
  error.code = code;
  error.name = code;
  return error;
}

export function createFactory<T = unknown>(portName: string): Factory<T> {
  const registry = new Map<string, Registration<T>>();
  return {
    register(kind, registration) {
      if (registry.has(kind)) throw coded("factory_duplicate_kind", portName);
      registry.set(kind, registration);
    },
    kinds() {
      return [...registry.keys()];
    },
    exampleConfig(kind) {
      const registration = registry.get(kind);
      return registration?.exampleConfig ? registration.exampleConfig() : {};
    },
    create(kind, config) {
      if (kind === "fake" && process.env["NODE_ENV"] !== "test") {
        throw coded("factory_fake_in_production", portName);
      }
      const registration = registry.get(kind);
      if (!registration) throw coded("factory_unknown_kind", kind);
      const errors = registration.validate(config) ?? [];
      if (errors.length > 0) {
        throw coded("factory_invalid_config", errors.map((error) => error.path).join(" "));
      }
      return registration.create(config);
    },
  };
}
