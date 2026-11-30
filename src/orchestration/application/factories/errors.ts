export const TEST_HOOKS_REFUSAL = "test hooks are only allowed when NODE_ENV=test";

export interface Coded extends Error {
  code: string;
}

export function coded(code: string, detail: string): Coded {
  const error = new Error(detail.length > 0 ? `${code} ${detail}` : code) as Coded;
  error.code = code;
  error.name = code;
  return error;
}
