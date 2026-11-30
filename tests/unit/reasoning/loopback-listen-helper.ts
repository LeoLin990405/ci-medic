export interface LoopbackListenTarget {
  once(event: "error", listener: (err: NodeJS.ErrnoException) => void): unknown;
  once(event: "listening", listener: () => void): unknown;
  off(event: "error", listener: (err: NodeJS.ErrnoException) => void): unknown;
  off(event: "listening", listener: () => void): unknown;
  listen(port: number, host: string): unknown;
  close(): unknown;
}

/**
 * Binds `server` to an ephemeral loopback port (`0`, `127.0.0.1`), attaching both `"error"` and
 * `"listening"` listeners so sandbox `EPERM`/`EACCES` or other listen errors reject immediately
 * without waiting for Vitest's test timeout or emitting unhandled EventEmitter errors.
 */
export async function listenLoopbackServer(
  server: LoopbackListenTarget,
  host = "127.0.0.1",
): Promise<void> {
  await new Promise<void>((resolveListen, rejectListen) => {
    const onErr = (err: NodeJS.ErrnoException): void => {
      server.off("listening", onListen);
      rejectListen(err);
    };
    const onListen = (): void => {
      server.off("error", onErr);
      resolveListen();
    };
    server.once("error", onErr);
    server.once("listening", onListen);
    server.listen(0, host);
  });
}

/**
 * Binds `server` to an ephemeral loopback port; closes the server and invokes `onPermissionDenied`
 * (typically `() => ctx.skip()`) if the sandbox denies loopback bind with `EPERM`/`EACCES`, while
 * rethrowing all other listen errors immediately.
 */
export async function listenLoopbackOrSkip(
  server: LoopbackListenTarget,
  onPermissionDenied: () => never,
  host = "127.0.0.1",
): Promise<void> {
  try {
    await listenLoopbackServer(server, host);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    server.close();
    if (code === "EPERM" || code === "EACCES") {
      onPermissionDenied();
    }
    throw err;
  }
}
