// Stand-in for node:worker_threads, seen only by Vitest's thread worker entry.
import { EventEmitter } from "node:events";

export const bus = new EventEmitter();
bus.setMaxListeners(50);

export const parentPort = {
  postMessage(data) {
    bus.emit("out", data);
  },
  on(event, callback) {
    if (event === "message") bus.on("in", callback);
  },
  off(event, callback) {
    if (event === "message") bus.off("in", callback);
  },
  removeAllListeners() {
    bus.removeAllListeners("in");
  },
};

export const isMainThread = false;
export const threadId = 1;
export const workerData = {};
export class Worker {
  constructor() {
    throw new Error("isolation: worker denied");
  }
}
export function getEnvironmentData() {
  return undefined;
}
export function setEnvironmentData() {}
