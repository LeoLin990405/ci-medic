import type { DisposeFacts, ScopeResource } from "../../ports/lifetime-scope.js";

export function terminalConfirmed(
  facts: DisposeFacts,
): facts is DisposeFacts & { terminal: "finished" | "stopped" } {
  if (facts.terminal !== "finished" && facts.terminal !== "stopped") return false;
  return facts.commands.every((command) => {
    if (command.status === "done") return true;
    if (command.status !== "dead") return false;
    if (command.error_code === "worker_unconfirmed") return false;
    return command.confirmed_gone === true;
  });
}

export function releaseConfirmed(
  resources: readonly ScopeResource[],
  terminal: "finished" | "stopped",
): void {
  for (const resource of resources) {
    if (resource.type === "launcher" || resource.type === "process") resource.end();
    else if (resource.type === "review_scratch") resource.remove();
    else if (terminal === "finished") resource.remove();
  }
}
