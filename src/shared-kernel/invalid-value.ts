/** Thrown when a value object rejects its input. `name` and `code` are both `InvalidValue`. */
export class InvalidValue extends Error {
  readonly code = "InvalidValue";
  readonly reason: string;

  constructor(reason: string) {
    super(`InvalidValue ${reason}`);
    this.name = "InvalidValue";
    this.reason = reason;
  }
}
