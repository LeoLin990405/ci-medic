# C8 specs: compose (Postgres main path), host image, quickstart

A 级只有两条部署路径；容器沙箱、出口代理、Worker 镜像归 c6b（R15），SQLite 归 c2b。下面的 compose / Dockerfile 片段是伪代码，不是可运行文件。需要宿主 Docker 的场景是 `MODE: external`（gate 的候选隔离容器不能使用 Docker，C1-GATE-05）；能静态检查或不需要 Docker 的部分拆成 `acceptance` 场景，在 gate 里跑。

| 路径 | 宿主进程 | Postgres 连接（由 `npm run setup` 写进 `.env`，D-2） | 沙箱 / Worker | 用途 |
|---|---|---|---|---|
| P1 compose | compose 的 `host` 容器 | compose 在服务里覆盖为 `postgres:5432` | worktree（只跑可信 fixture）/ mock | 主路径、演示 |
| P2 quickstart | 本机 `npm run quickstart` | `.env` 中的 `127.0.0.1:55433` | 同上 | 评委 15 分钟上手（PRD M7：Node 26 + Docker） |

### Requirement: C8-CMP-01 compose services pinned by digest
The system SHALL ship `docker-compose.yml` with exactly the services `postgres`, `migrate`, `host` and, under profile `test`, `postgres-test`; `postgres` and `postgres-test` SHALL use `postgres:16.16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d`; `migrate` and `host` SHALL build from `Dockerfile` whose every `FROM` is pinned by digest; no service SHALL mount the Docker socket; every published port SHALL bind `127.0.0.1`.

```
# 伪代码
postgres:      ports ["127.0.0.1:55433:5432"]；init deploy/postgres/init/01-roles.sh（经 psql -v 传参）只建角色 cimedic_owner、cimedic_app 与库 cimedic；表级授权由 C2 迁移完成（C2-PRIV-01，U4-25）
               密码取 .env 的 PG_OWNER_PASSWORD、PG_APP_PASSWORD；healthcheck pg_isready
postgres-test: profile test；tmpfs 数据目录；ports ["127.0.0.1:55432:5432"]
migrate:       command npm run migrate；MIGRATION_DATABASE_URL 由 PG_OWNER_PASSWORD 拼出、主机名 postgres；depends_on postgres: service_healthy（C2-A21）
host:          depends_on migrate: service_completed_successfully；DATABASE_URL 由 PG_APP_PASSWORD 拼出、主机名 postgres
               CIMEDIC_API_BIND=0.0.0.0 + CIMEDIC_ALLOW_NON_LOOPBACK=true（容器内监听）；ports ["127.0.0.1:8787:8787"]
               read_only；tmpfs /tmp；user 10001；volumes data:/app/data（镜像里 /app/data、/app/data/blobs 预建，属主 10001，blobs 权限 0700，C2 U11）
volumes:       data
```

#### Scenario: C8-CMP-01a services, pins and exposure are statically correct
- MODE: acceptance
- GIVEN `docker-compose.yml` 与 `Dockerfile`
- WHEN 用 YAML 解析 compose 文件（不调用 Docker），并逐行解析 Dockerfile 的 `FROM`
- THEN 服务集合恰为 `{postgres, migrate, host, postgres-test}`，`postgres-test` 只在 profile `test` 下；每个 `image` 与每个 `FROM` 都匹配 `^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$`；没有 `latest`；没有任何 volume 指向 `/var/run/docker.sock`；每个 `ports` 项都以 `127.0.0.1:` 开头；`host` 依赖 `migrate: service_completed_successfully`，`migrate` 依赖 `postgres: service_healthy`

### Requirement: C8-CMP-02 ordered startup to a working goal
The system SHALL start `migrate` only after `postgres` is healthy and `host` only after `migrate` completed successfully, and SHALL then serve a ready control plane on `127.0.0.1:8787` that runs PRD-S1.

#### Scenario: C8-CMP-02a default stack runs PRD-S1 end to end
- MODE: external
- GIVEN 干净机器，`npm ci && npm run setup`；`.env` 中 provider 改为 scripted（剧本取 `shop/off-by-one`）
- WHEN 运行 `docker compose up -d`，轮询 `/readyz`，然后 `npm run cli -- goal submit --fixture shop --scenario off-by-one --wait`
- THEN 120 s 内 `/readyz` 200；`migrate` 以 0 退出且 `State.FinishedAt` 早于 `host` 的 `State.StartedAt`；提交命令退出 0，Goal `finished(fixed)`

#### Scenario: C8-CMP-02b database loss keeps the host not ready
- MODE: external
- GIVEN 默认栈运行中
- WHEN `docker compose stop postgres`，轮询 `/readyz` 并 `POST /v1/goals`；再 `docker compose start postgres`
- THEN `/readyz` 503，`failing` 含 `db`；`POST` 返回 503 `not_ready`；重新启动后 60 s 内恢复 200

### Requirement: C8-CMP-03 loopback-only exposure at runtime
The system SHALL be reachable on ports 8787 and 55433 only from the host's loopback interface.

#### Scenario: C8-CMP-03a non-loopback access refused
- MODE: external
- GIVEN 默认栈运行中
- WHEN 从宿主的非 loopback 地址分别连接 8787 和 55433
- THEN 两个连接都失败

### Requirement: C8-CMP-04 container sandbox cannot be enabled in A level
The system SHALL refuse to start when `sandbox.container` or `worker.real` is turned on before c6b is merged, with exit code 78 and a message containing `requires c6b` (D-3 closed; C1-FLAG-01 v5; the C6 factory code is not required, register C8 U4-12 rejected).

#### Scenario: C8-CMP-04a container flags fail start-up
- MODE: acceptance
- GIVEN 下表的开关设置，其余为合法的 quickstart 配置
- WHEN 启动 host（`node dist/main.js`，不需要 Docker）
- THEN 结果如表；两行都没有留下进程，也没有任何 Worker 被启动

Examples:

| 行 | 开关 | 结果 |
|---|---|---|
| container | `CIMEDIC_FLAG_SANDBOX_CONTAINER=true` | 退出 78，stderr 含 `requires c6b` |
| real-worker | `CIMEDIC_FLAG_WORKER_REAL=true`、`CIMEDIC_FLAG_SANDBOX_CONTAINER=true` | 同上 |

### Requirement: C8-IMG-01 host image
The system SHALL build the host image from `node:26.13.1-<variant>@sha256:<digest>`, install with `npm ci --omit=dev --ignore-scripts` only, pre-create `/app/data` (owner 10001) and `/app/data/blobs` (owner 10001, mode 0700) so that the named volume inherits them, and run as uid 10001.

#### Scenario: C8-IMG-01a Dockerfile is pinned and reproducible
- MODE: acceptance
- GIVEN `Dockerfile`
- WHEN 逐行解析
- THEN `FROM` 含 `@sha256:`；安装依赖的行恰为 `npm ci --omit=dev --ignore-scripts`，没有 `npm install`；有 `USER 10001`；创建 `/app/data/blobs` 的行设置属主 10001、权限 0700

#### Scenario: C8-IMG-01b running image has the expected owner and modes
- MODE: external
- GIVEN 构建好的 host 镜像，以及下表的卷状态
- WHEN 在该卷上运行 `docker run --rm <image> sh -c 'id -u; stat -c "%u %a" /app/data/blobs'`，再以该卷启动 host
- THEN 结果如表

Examples:

| 行 | 卷状态 | 结果 |
|---|---|---|
| fresh | 新建的命名卷 | 输出 `10001` 与 `10001 700`；host 启动成功 |
| wide | 卷里的 `blobs/` 被预先改为 0777 | host 启动失败 78，含 `blobs directory permissions too wide`（C2 的检查） |

### Requirement: C8-QS-01 quickstart with Node and Docker
The system SHALL provide `npm run quickstart` that, after `npm ci`, `npm run setup` and `docker compose up -d postgres migrate`, validates the configuration before touching anything else, then starts a single host process on the machine using the `.env` connection to `127.0.0.1:55433`, with worktree sandbox and mock Worker, using either the scripted provider (no key) or the default provider `anthropic` with one key; `--detach` SHALL start it in the background, write its pid to `data/quickstart.pid`, wait until `/readyz` is 200 (≤ 60 s) and print `next: npm run cli -- goal submit --fixture shop --scenario off-by-one --wait`; `--stop` SHALL stop it by that pid.

#### Scenario: C8-QS-01a quickstart ready and stoppable
- MODE: external
- GIVEN 已执行 `npm ci`、`npm run setup`、`docker compose up -d postgres migrate`；provider 为 scripted
- WHEN 运行 `npm run quickstart -- --detach`，再运行它打印的 `next:` 命令，最后 `npm run quickstart -- --stop`
- THEN 第一个命令 60 s 内退出 0 并打印 `next:` 行；Goal `finished(fixed)`；`--stop` 之后 `data/quickstart.pid` 中的进程不存在

#### Scenario: C8-QS-01b quickstart with the default provider but no key fails fast
- MODE: acceptance
- GIVEN `.env` 由 `setup` 生成，provider 为默认的 `anthropic`，没有 `ANTHROPIC_API_KEY`
- WHEN 运行 `npm run quickstart -- --detach`（不需要 Docker：配置校验在连接数据库之前）
- THEN 退出码 78，错误含 `ANTHROPIC_API_KEY` 与 `.env.example` 提示，不含任何值；没有留下后台进程

### Requirement: C8-QS-02 setup helper
The system SHALL provide `npm run setup` that creates `.env` from `.env.example` if absent; fills only empty values of the three role tokens (48 random characters each, pairwise distinct) and of `PG_OWNER_PASSWORD`, `PG_APP_PASSWORD` (32 random characters from `[A-Za-z0-9]` only, so that they need no URL escaping and no compose `$` escaping); writes `DATABASE_URL=postgres://cimedic_app:<PG_APP_PASSWORD>@127.0.0.1:55433/cimedic` and `MIGRATION_DATABASE_URL=postgres://cimedic_owner:<PG_OWNER_PASSWORD>@127.0.0.1:55433/cimedic` when they are empty; never prints any generated value; never overwrites a non-empty value; and leaves `.env` with mode `0600`.

#### Scenario: C8-QS-02a setup generates, never prints, never overwrites
- MODE: acceptance
- GIVEN 下表的初始状态
- WHEN 运行 `npm run setup` 两次并捕获全部输出
- THEN 结果如表；所有行的输出都不含任何生成值；`.env` 权限 `0600`；`loadConfig` 能解析生成的 `.env`（provider 为 scripted 时）

Examples:

| 行 | 初始 | 结果 |
|---|---|---|
| fresh | 没有 `.env` | 五个密码/令牌被填上，三个 token 两两不同；两个连接串由对应密码拼出；第二次运行后全部不变 |
| partial | `.env` 已有 `CIMEDIC_TOKEN_ADMIN=<值 A>` 与自定义的 `DATABASE_URL` | 这两项保持不变；其余被填上 |
