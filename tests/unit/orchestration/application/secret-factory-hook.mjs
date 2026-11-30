// Test loader: installed before src/main.ts registers register-ts.mjs.
import { register } from "node:module";

await register(new URL("./secret-factory-resolve.mjs", import.meta.url).href, import.meta.url);
