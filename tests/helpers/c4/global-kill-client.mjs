import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

const [infraPath, killId, harnessPath, dataDir] = process.argv.slice(2);
if (typeof dataDir !== "string" || !isAbsolute(dataDir)) throw new Error("invalid C4 global kill data directory");
const infra = await import(pathToFileURL(infraPath).href);
const harness = JSON.parse(readFileSync(harnessPath, "utf8"));
const plan = harness.global_kill;
if (typeof plan !== "object" || plan === null || Array.isArray(plan) ||
    Object.keys(plan).some((key) => key !== "kill_caller_after_members") ||
    !Number.isInteger(plan.kill_caller_after_members) || plan.kill_caller_after_members < 1 || plan.kill_caller_after_members > 64) {
  throw new Error("invalid C4 global kill caller plan");
}
let processedMembers = 0;
const store = infra.EventStoreFactory.create("postgres", {
  database_url: process.env.GATE_DATABASE_URL,
  data_dir: dataDir,
}, {
  hooks: {
    afterKillMemberCommit() {
      processedMembers += 1;
      if (processedMembers === plan.kill_caller_after_members) process.kill(process.pid, "SIGKILL");
    },
  },
});
try {
  await store.start();
  const requestId = `r_01JD${"0".repeat(20)}GK`;
  await store.requestKill("*", "operator:admin", killId, {
    request_id: requestId,
    audit: { role: "admin", action: "kill_global", target: "*", request_id: requestId, kill_id: killId },
  });
} catch (error) {
  const record = error && typeof error === "object" ? error : {};
  const name = typeof record.name === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(record.name) ? record.name : "UnknownError";
  const code = typeof record.code === "string" && /^[A-Z0-9_]+$/.test(record.code) ? record.code : undefined;
  const errors = Array.isArray(record.errors)
    ? record.errors.map((item) => item && typeof item === "object" ? {
      path: typeof item.path === "string" && /^\/[A-Za-z0-9_/-]+$/.test(item.path) ? item.path : undefined,
      code: typeof item.code === "string" && /^[a-z0-9_]+$/.test(item.code) ? item.code : undefined,
    } : {}).filter((item) => item.path !== undefined || item.code !== undefined)
    : undefined;
  process.stderr.write(`C4 global kill client failed ${JSON.stringify({ name, ...(code ? { code } : {}), ...(errors?.length ? { errors } : {}) })}\n`);
  process.exitCode = 1;
} finally {
  await store.dispose?.();
}
