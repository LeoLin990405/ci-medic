// Test preload. The first stdout write is padded past the pipe buffer so a
// reader that stops at the config line leaves the drain pending.
const original = process.stdout.write.bind(process.stdout);
let padded = false;

process.stdout.write = function (chunk, encoding, callback) {
  if (!padded) {
    padded = true;
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    const body = text + "X".repeat(256 * 1024);
    if (typeof encoding === "function") return original(body, encoding);
    return original(body, encoding, callback);
  }
  if (typeof encoding === "function") return original(chunk, encoding);
  return original(chunk, encoding, callback);
};
