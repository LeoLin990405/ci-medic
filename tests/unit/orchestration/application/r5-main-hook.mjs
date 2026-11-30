import { register } from "node:module";

await register(new URL("./r5-main-resolve.mjs", import.meta.url).href, import.meta.url);
