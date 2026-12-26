# Veilgate Netlify Edge Functions 示例：仅改配置即可上线

这是一个「开箱即用」的 Netlify Edge Functions 示例，与 [Cloudflare Pages 示例](../cloudflare) 使用同一套
Veilgate 运行时与配置：

- **前端 + 拦截器**：Netlify Edge Functions 的 [`netlify/edge-functions/gateway.ts`](netlify/edge-functions/gateway.ts) 捕获全部请求；认证面板由 [`@veilgate/auth`](../../packages/auth) 内置提供，受保护内容来自 OSS。
- **存储**：Aliyun OSS（[`@veilgate/storage-aliyun-oss`](../../packages/storage-aliyun-oss)），`_auth/` 存认证状态与吊销列表，`site/` 存受保护文件。
- **访问权限**：Ed25519 证书登录（[`@veilgate/login-cert`](../../packages/login-cert)），CA 只部署公钥，服务端校验证书签名、持有者签名与吊销列表。
- **运维与文件解耦**：升级站点内容、签发/吊销证书、补 OSS 配置都通过环境变量或 [`@veilgate/ops-cli`](../../packages/ops-cli) 完成，**不需要改本目录的 TypeScript**。

## 域名与拓扑

| 地址 | Netlify 站点 | 职责 |
| --- | --- | --- |
| `https://www.example.com`（`PUBLIC_HOST`） | `veilgate-main` | 门禁 + `/_auth/complete` 会话桥 + 受保护 OSS 资源 |
| `https://auth.example.com`（`AUTH_HOST`） | `veilgate-auth` | `/_auth/` 证书认证面板、签发/校验/注销接口 |

两个站点部署同一份代码与同一份 `netlify.toml`，只导入不同的环境变量文件：auth 站点导入 `auth.env`，
main 站点导入 `main.env`。这样 `SESSION_SIGNING_KEY` 只出现在 auth 站点，主站只持有验签公钥。

> Netlify 默认的 `*.netlify.app` 域名会被上游 `@veilgate/platform-netlify` 主动拦截（返回统一 404，无配置开关）。**必须为两个站点分别绑定自定义域名**。

## 1. 准备与构建

需要 Node.js 20+、pnpm、一个 OSS bucket（及具备读写权限的 AccessKey），以及两个已指向 Netlify 的自定义域名。

在仓库根目录执行：

```bash
pnpm install
pnpm build
```

### 套用到已有工作区

如果要在本方案基础上建立自己的项目仓库，可在消费项目根目录执行上游脚手架（幂等，不覆盖已有文件，也不会写入私钥或执行部署）：

```bash
curl -fsSL https://raw.githubusercontent.com/teddyxlandlee/veilgate/main/scripts/apply-netlify-example.sh -o /tmp/apply-veilgate-netlify.sh
bash /tmp/apply-veilgate-netlify.sh --ref v0.1.7

# 或直接通过管道执行（无需保存脚本文件）：
curl -fsSL https://raw.githubusercontent.com/teddyxlandlee/veilgate/v0.1.7/scripts/apply-netlify-example.sh | bash -s -- --ref v0.1.7
```

它会添加 Veilgate submodule、注册 pnpm workspace、生成 `veilgate-netlify/` 薄接线（含 `netlify.toml` 与 `netlify/edge-functions/` 入口），并可选在本地初始化 CA/会话密钥（默认 `<app-dir>/.veilgate-state/`）。之后从本文第 2 步继续，只需改配置。生产环境请将 `--ref` 固定到具体 tag 或 commit。

## 2. 生成密钥与证书（证书管理工具）

```bash
pnpm --filter @veilgate/example-netlify ops -- init
pnpm --filter @veilgate/example-netlify ops -- cert issue --sub alice
```

产物默认位于 `examples/netlify/.veilgate-state/`（已 `.gitignore`，目录 `0700`、文件 `0600`）：

| 文件 | 用途 |
| --- | --- |
| `ca-private.pem` / `ca-public.pem` / `ca-fingerprint.txt` | CA 密钥对与指纹；**私钥只留本地**，Netlify 只需要公钥 |
| `session-private.pem` / `session-public.pem` / `bridge-credential.txt` | 会话签名密钥与主站交换凭证 |
| `certs/<jti>.json` | 已签发证书索引（不含私钥） |
| `users/<sub>-<jti>.private.pem`、`users/<sub>-<jti>.certificate.txt` | 登录时粘贴到浏览器面板的用户私钥与证书 |

工具不会覆盖已有私钥，也不会把私钥写到 `$HOME` 或其他工作区之外；确需把状态目录放到外部时，必须显式同时传 `--state-dir <DIR>` 与 `--allow-external-state`。

其他证书管理命令：

```bash
pnpm --filter @veilgate/example-netlify ops -- cert list
pnpm --filter @veilgate/example-netlify ops -- cert verify <certificate-file>
pnpm --filter @veilgate/example-netlify ops -- cert revoke <jti>
```

## 3. 生成两个 Netlify 站点的环境变量

准备本地 OSS 配置文件 `examples/netlify/oss.env`（已 `.gitignore`，不要提交）：

```dotenv
OSS_REGION=oss-cn-shanghai
OSS_BUCKET=your-bucket
OSS_ACCESS_KEY_ID=...
OSS_ACCESS_KEY_SECRET=...
# OSS_SECURITY_TOKEN=...
# OSS_ENDPOINT=https://oss-accelerate.aliyuncs.com
```

然后导出配置：

```bash
pnpm --filter @veilgate/example-netlify ops -- env export \
  --public-host www.example.com \
  --auth-host auth.example.com \
  --oss-env ./oss.env
```

生成的 `.veilgate-state/env/auth.env` 和 `.veilgate-state/env/main.env` 按职责严格隔离：

- `auth.env`：`SESSION_SIGNING_KEY`、`VEILGATE_CA_PUBLIC_KEY`、`VEILGATE_EXPECTED_ISSUER`、`AUTH_BRIDGE_CREDENTIAL`、拓扑与 OSS 变量；
- `main.env`：`SESSION_VERIFY_KEYS`、`AUTH_BRIDGE_CREDENTIAL`、`SITE_*`、拓扑与 OSS 变量；
- 两个文件都不含 CA 私钥与用户私钥；**不要把 `auth.env` 导入主站站点**。

`--public-host` 与 `--auth-host` 也可以直接写在 `oss.env`（或进程环境变量）中，此时命令可简化为 `veilgate-ops env export --oss-env ./oss.env`；命令行参数优先于文件。

完整变量说明见 [`.env.example`](.env.example) 与根目录 [README](../../README.md#环境变量)。可选 `SITE_KEY_PREFIX`（默认 `site/`）、`SITE_CACHE_POLICY`（`revalidate` / `immutable` / JSON 策略）、`SITE_ETAG`（`content` / `stored` / `none`）都只改配置即可生效。

## 4. 部署两个 Netlify 站点

在 Netlify 分别创建 `veilgate-auth` 与 `veilgate-main` 两个站点，都从本仓库导入，构建设置相同：

- **Base directory**：留空（仓库根目录）
- **Package directory**：`examples/netlify`
- **Build command**：`pnpm --filter @veilgate/example-netlify... build`（末尾 `...` 会连带构建 `packages/*`，否则干净 checkout 上缺少 `dist/` 会编译失败）
- **Build output directory**：`examples/netlify/public`
- **Edge Functions directory**：`examples/netlify/netlify/edge-functions`
- **Node version**：22（`netlify.toml` 已固定 `NODE_VERSION=22`）

构建命令、发布目录和 Edge Functions 目录已经写在 [`netlify.toml`](netlify.toml) 里，不需要在 Netlify 页面重复填写。该文件通过 Package directory 被找到，但其中所有路径仍相对仓库根目录解析。

把上一步的 `auth.env` 导入 `veilgate-auth` 的环境变量，把 `main.env` 导入 `veilgate-main` 的环境变量；作用域至少包含 **Production** 与 **Functions**（Edge Functions 运行时需要读取这些变量）。然后分别绑定 `AUTH_HOST` 与 `PUBLIC_HOST` 为两个站点的自定义域名，等待 HTTPS 证书签发完成并触发部署。

> 修改 Netlify 环境变量后需要重新部署，运行中的 Edge Function 不会自动刷新配置。

## 5. 上传受保护数据（数据上传工具）

准备一个本地目录（例如以本目录的 [`site/`](site) 为模板），上传到 OSS 的 `site/`：

```bash
pnpm --filter @veilgate/example-netlify ops -- upload \
  --dir ./site \
  --prefix site/ \
  --oss-env ./oss.env \
  --dry-run         # 先预演，确认键名与内容类型
pnpm --filter @veilgate/example-netlify ops -- upload \
  --dir ./site \
  --prefix site/ \
  --oss-env ./oss.env \
  --delete          # 可选：删除 OSS 上已不存在的旧文件
```

上传使用同一套 OSS V4 签名适配器与 `site/` 键空间守卫；隐藏文件、符号链接会被跳过。上传完即可在已登录状态访问，无需重新部署 Netlify 或修改代码。

## 6. 登录与吊销

1. 打开 `https://<AUTH_HOST>/`（自动 302 到 `/_auth/`），导入 `.veilgate-state/users/` 下的用户私钥与证书，点击登录。
2. 点击面板给出的「完成主站登录」链接，主站设置仅对 `PUBLIC_HOST` 有效的 `__Host-` Cookie。
3. 打开 `https://<PUBLIC_HOST>/`，即可看到 `site/index.html`；未登录时所有路径返回逐字节一致的固定 404。
4. 吊销证书：先 `cert revoke <jti>` 更新本地 `revoked.json`，再发布到 OSS 的 `_auth/revoked.json` 使其生效：

```bash
pnpm --filter @veilgate/example-netlify ops -- cert publish-revoked --oss-env ./oss.env
```

## 文件一览

| 文件 | 作用 |
| --- | --- |
| [`netlify.toml`](netlify.toml) | Netlify 构建命令、发布目录、Edge Function 路由 |
| [`netlify/edge-functions/gateway.ts`](netlify/edge-functions/gateway.ts) | Netlify Edge Function 入口，加载编译好的 `dist/gateway.js`；改源码后需先 `pnpm build` |
| [`src/gateway.ts`](src/gateway.ts) | 平台入口、auth 域根路径 302、isolate 内栈复用 |
| [`src/runtime.ts`](src/runtime.ts) | 重导出 [`@veilgate/example-runtime`](../../packages/example-runtime) 的共享运行时组装 |
| [`public/index.html`](public/index.html) | Netlify 发布目录占位文件（请求由 Edge Function 捕获） |
| [`site/`](site) | 可上传的受保护站点模板 |
| [`.env.example`](.env.example) | 配置变量模板 |
| [`test/example.test.ts`](test/example.test.ts) | 使用签名 fake OSS 的完整流程测试（统一 404、证书登录、会话交接、OSS 读取、吊销、`.netlify.app` 拦截） |

## 测试

在仓库根目录：

```bash
pnpm test          # 构建全部包并运行全部测试
pnpm test:unit     # 跳过构建
```

## 注意事项

- `*.netlify.app` 预览域名不对外提供服务；自定义域名是硬性前提。
- 不要在两个站点之间混用 env 文件；auth 站点不应导入 `main.env`，主站站点不应导入 `auth.env`。
- 不要把 CA 私钥、会话签名私钥、`AUTH_BRIDGE_CREDENTIAL` 或 OSS AccessKey 放进代码库或与共享资源目录。
- OSS V4 签名绑定 HTTP method，Signed URL 必须直达 OSS 端点（或 accelerate 端点），不要经过会改写方法的 CDN/代理。
- 一次性登录码默认经通用 `ObjectStore` 消费，无原子条件删除；多实例并发交换时需另注入带原子消费的 `LoginCodeStore`。
