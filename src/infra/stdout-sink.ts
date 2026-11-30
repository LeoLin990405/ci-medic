// Host log sink. write() returns before a blocked stdout drain finishes.
export interface StdoutSink {
  write(line: string): void | Promise<void>;
}

export function createStdoutSink(): StdoutSink {
  return {
    write(text: string): void | Promise<void> {
      const ok = process.stdout.write(`${text}\n`);
      if (ok) return;
      return new Promise((resolve) => {
        process.stdout.once("drain", () => resolve());
      });
    },
  };
}
