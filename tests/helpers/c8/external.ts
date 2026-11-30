import { cpSync, lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { REPO_ROOT } from "../repo.js";
import { run, type RunResult } from "../proc.js";
import { requireRepoFile, requireScript } from "./entry.js";

export function prepareExternalRepo(dir: string): string {
  requireRepoFile("docker-compose.yml");
  requireRepoFile("Dockerfile");
  for (const script of ["cli", "setup", "quickstart"]) requireScript(script);
  return copyCandidateRepo(join(dir, "repo"));
}

export function copyCandidateRepo(target: string): string {
  const files = run("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: REPO_ROOT });
  if (files.code !== 0) throw new Error("cannot enumerate the C8 test candidate");
  mkdirSync(target, { recursive: true });
  for (const rel of new Set(files.stdout.split("\0").filter(Boolean))) {
    const name = basename(rel);
    if (rel.startsWith("data/") || name === "ref.wav" || (name.startsWith(".env") && name !== ".env.example")) continue;
    const source = join(REPO_ROOT, rel);
    const info = lstatSync(source, { throwIfNoEntry: false });
    if (info === undefined || (!info.isFile() && !info.isSymbolicLink())) continue;
    const destination = join(target, rel);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(source, destination, { verbatimSymlinks: true });
  }
  return target;
}

export function npmIn(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 120_000): RunResult {
  return run("npm", args, { cwd, env, timeoutMs });
}

export function compose(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 120_000): RunResult {
  return run("docker", ["compose", ...args], { cwd, env, timeoutMs });
}

export function docker(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 120_000): RunResult {
  return run("docker", args, { env, timeoutMs });
}

export async function get(url: string, timeoutMs = 10_000): Promise<{ status: number; body: string }> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return { status: response.status, body: await response.text() };
}
