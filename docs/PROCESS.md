# 开发流程

## 模型接入

C5 的 E0 交付之前不得把 decision.v1 接到真实模型

## runner 的使用和合并

可信 runner 是 main 的独立检出，路径是 `<repo>.gate-runner/`。

gate 只通过这一条启动：

```
node <runner>/gate/driver/index.mjs --repo <path> --sha <S>
```

不在宿主上执行候选仓库的 Makefile、`package.json` scripts，或候选自己的 `gate/`。`core-touch` 只告警，不能因为这一步让运行失败。

合并只认可信 runner 对正在合并的那个 SHA 当场跑出的回执，末行必须是 `GATE PASS <S> complete`。只在候选仓库里找到的回执不够。`GATE PASS <S> self-check` 不是合并凭据。

合并时先对正在合并的 SHA 跑 gate。回执通过之后，再把 runner 快进到新的 main。

C1 引导：先核对 `git rev-parse F:gate/driver` 与 `git rev-parse F:gate/tools` 等于已审计的树哈希，再从 `git archive F gate/driver gate/tools` 解出的目录运行驱动。带 `.git` 的检出不能当作解包副本。
