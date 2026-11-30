// Installed before src/main.ts registers register-ts.mjs.
import { register } from "node:module";

await register(new URL("./r37-main-resolve.mjs", import.meta.url).href, import.meta.url);
