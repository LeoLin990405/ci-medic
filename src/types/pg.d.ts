declare module "pg" {
  export class Client {
    constructor(config: { connectionString: string; connectionTimeoutMillis?: number });
    connect(): Promise<void>;
    query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
    on(event: "notification", listener: (message: { channel?: string }) => void): void;
    on(event: "error", listener: (error: unknown) => void): void;
    on(event: "end", listener: () => void): void;
    end(): Promise<void>;
  }
  const pg: { Client: typeof Client };
  export default pg;
}
