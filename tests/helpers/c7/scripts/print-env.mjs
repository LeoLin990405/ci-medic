// Acceptance-command stand-in: prints the names of the environment variables it sees, then
// exits 1 (C7-INT-02a [env]).
process.stdout.write(`${Object.keys(process.env).sort().join("\n")}\n`);
process.exit(1);
