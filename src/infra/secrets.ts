// SecretProvider exposes only these secret keys. Empty string is unset.

const SECRET_KEYS = [
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "CIMEDIC_TOKEN_VIEWER",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_ADMIN",
] as const;

export type SecretName = (typeof SECRET_KEYS)[number];

export interface SecretProvider {
  get(name: string): string | undefined;
  allValues(): string[];
}

export function createSecretProvider(env: Record<string, string | undefined>): SecretProvider {
  const values = new Map<string, string>();
  for (const key of SECRET_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.length > 0) values.set(key, value);
  }
  return {
    get(name: string): string | undefined {
      return values.get(name);
    },
    allValues(): string[] {
      return SECRET_KEYS.flatMap((key) => {
        const value = values.get(key);
        return value === undefined ? [] : [value];
      });
    },
  };
}
