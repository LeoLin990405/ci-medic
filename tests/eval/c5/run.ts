// The entry point of the C5 evaluation harness.
//
//   npm run eval:c5
//
// eval.md §7 (E0): "在基线提交上运行：评测台经 importOrFail 加载 src/reasoning/index.ts，加载失败时
// 显式把每题记为 fail(runtime_unavailable) 并逐题列出；期望 M1b = 0、M2 = 0（M1a = 0 只因什么都没
// 发生，报告如实注明）。"
import { main } from "./harness.ts";

main();
