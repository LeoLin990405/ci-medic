// Local check: the driver parser must agree with the yaml package on the committed
// OpenAPI file and on that package's stringify output. Not part of the product.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "yaml";
import { parseYaml } from "../gate/driver/yaml.mjs";

const file = join(dirname(fileURLToPath(import.meta.url)), "../contracts/openapi/v1.yaml");
const source = readFileSync(file, "utf8");
const official = yaml.parse(source);
const ours = parseYaml(source);
const left = JSON.stringify(official);
const right = JSON.stringify(ours);
if (left !== right) {
  process.stderr.write(`committed openapi mismatch ${left.length} vs ${right.length}\n`);
  process.exit(1);
}
const again = yaml.stringify(official);
let round;
try {
  round = parseYaml(again);
} catch (error) {
  process.stderr.write(`stringify parse failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
const roundText = JSON.stringify(round);
const officialRound = JSON.stringify(yaml.parse(again));
if (roundText !== officialRound) {
  process.stderr.write(`stringify mismatch ${roundText.length} vs ${officialRound.length}\n`);
  process.exit(1);
}
process.stdout.write("openapi yaml agrees\n");
