# Netlify 最小示例（`@veilgate/login-cert`）

这个示例把一个完整的 Veilgate 部署放进一个 Netlify 站点。它使用
[`@veilgate/login-cert`](../../packages/login-cert) 的 Ed25519 证书登录，
采用推荐的 `auth-origin` + `main-callback` 拓扑，并用 Netlify Blobs
保存一次性登录码。

```text
www.example.com                       auth.example.com
  /                   受保护资源         /_auth/            证书登录面板
  /_auth/complete     会话桥             /_auth/verify      校验证书与持有者签名
  /_auth/logout       清主站 Cookie      /_auth/exchange    服务端 code 交换
                                       /...               固定 404
```

一个 catch-all Edge Function 同时处理两个 host；host 角色只来自部署配置，
不来自请求头。未登录时，所有受保护路径都返回同一份固定 404。

## 目录

| 文件 | 作用 |
|---|---|
| [`netlify.toml`](netlify.toml) | Netlify 构建、发布目录和 Edge Function 路由。 |
| [`netlify/edge-functions/gateway.ts`](netlify/edge-functions/gateway.ts) | Edge Function 入口。 |
| [`src/gateway.ts`](src/gateway.ts) | 按 isolate 缓存静态栈；每个请求重新组装 `RuntimeContext`。 |
| [`src/runtime.ts`](src/runtime.ts) | 组装配置、证书登录、认证运行时、会话桥和资源路由器。 |
| [`src/netlify-blobs.ts`](src/netlify-blobs.ts) | 把 Netlify Blobs 包装成 Veilgate 的 `ObjectStore`。 |
| [`src/site.ts`](src/site.ts) | 示例内置的受保护页面。 |
| [`scripts/create-demo-credentials.mjs`](scripts/create-demo-credentials.mjs) | 生成本地 CA、会话密钥、用户证书和 Netlify 环境变量。 |
| [`.env.example`](.env.example) | Netlify 环境变量模板。 |

## 前置条件

- Node.js 20 或更高版本，以及 pnpm。
- 一个 Netlify 站点，以及两个指向该站点的自定义域名，例如
  `www.example.com` 和 `auth.example.com`。
- 两个域名都配置好 HTTPS。`*.netlify.app` 预览域名会被 Veilgate 主动拒绝，
  这是设计行为，不是部署失败。

## 1. 安装并生成凭据

在仓库根目录执行：

```bash
pnpm install
pnpm build
pnpm --filter @veilgate/example-netlify credentials
```

第三条命令会在 `examples/netlify/.veilgate-demo/` 生成：

- `ca-private.pem` / `ca-public.pem`：**CA 私钥只保存在本机**，Netlify 只拿公钥。
- `session-private.pem` / `session-public.pem`：会话签名密钥。
- `bridge-credential.txt`：主站桥访问 `/_auth/exchange` 的服务端凭证。
- `user-private.pem` / `user-certificate.txt`：供认证面板导入的演示用户密钥和证书。
- `env.txt`：可直接粘贴到 Netlify 的四个值。

这些文件都在 `.gitignore` 中。重复执行脚本会复用 CA 和会话密钥，并签发新的用户证书。

## 2. 创建 Netlify 站点

1. 从 Git 仓库导入这个仓库。
2. **Base directory 留空**，**Package directory 填 `examples/netlify`**。
   这个仓库是 pnpm monorepo，依赖安装必须在仓库根目录进行；`workspace:*`
   依赖和 `pnpm-lock.yaml` 都在根目录。
3. Build command、Publish directory 和 Edge Functions directory 由
   [`netlify.toml`](netlify.toml) 提供，不需要在 UI 里重复填写。配置中的路径
   都相对于 **Base directory**（仓库根）。
4. 设置环境变量。把 [`.env.example`](.env.example) 复制成自己的清单，填入
   真实的 host 和 `.veilgate-demo/env.txt` 中的生成值。变量的作用域至少包含
   **Production** 和 **Functions**；否则 Edge Function 在运行时读不到。
5. 把 `PUBLIC_HOST` 和 `AUTH_HOST` 指向的两个域名都绑定到**同一个**站点，
   等待 HTTPS 证书签发。

关键变量：

| 变量 | 说明 |
|---|---|
| `PUBLIC_HOST` | 主站 host，例如 `www.example.com`。 |
| `AUTH_HOST` | 认证 origin host，例如 `auth.example.com`；不能等于 `PUBLIC_HOST`。 |
| `AUTH_MODE` | 本示例使用 `auth-origin`。 |
| `SESSION_HANDOFF` | 本示例使用 `main-callback`。 |
| `SESSION_SIGNING_KEY` | 仅 auth 使用的 Ed25519 私钥；支持 PEM、base64(PEM) 或 JSON。 |
| `SESSION_VERIFY_KEYS` | 主站和会话桥使用的公钥；支持单个公钥或 JSON 数组。 |
| `AUTH_BRIDGE_CREDENTIAL` | 主站桥调用 auth origin `/_auth/exchange` 的服务端凭证。 |
| `VEILGATE_CA_PUBLIC_KEY` | CA 公钥。**绝不要把 CA 私钥放进 Netlify。** |
| `VEILGATE_EXPECTED_ISSUER` | 可选的证书 `iss` 固定值，演示脚本签发的是 `veilgate-ca`。 |
| `AUTH_STATE_STORE` | 可选，Netlify Blobs store 名称；默认 `veilgate-auth`。 |

部署完成后，访问 `https://AUTH_HOST/_auth/`。把
`user-private.pem` 和 `user-certificate.txt` 分别粘贴到面板中，点击“登录 / 刷新登录”。
面板会显示一次性登录码和“完成主站登录”链接；点击后，主站才设置 host-only
的 `__Host-` 会话 Cookie。然后访问 `https://PUBLIC_HOST/`。

> 私钥会以不可导出的 `CryptoKey` 存到 auth 域的 IndexedDB。每个浏览器/设备
> 需要单独导入；演示脚本每次会生成新的用户密钥。

## 3. 工作方式

请求进入 `gateway.ts` 后：

1. `@veilgate/platform-netlify` 把 Netlify 的 env、`fetch`、缓存和
   `waitUntil` 交给 `createExampleGateway()`。
2. `src/runtime.ts` 从环境变量构造 `DeploymentConfig` 和
   `VeilgateCertificateLoginMethod`。`resolveDeploymentConfig()` 会重新校验
   `login-cert` 的凭据保管类型，拒绝不安全的同源组合。
3. 认证运行时在 auth host 上提供：
   - 内置的证书登录面板（`/_auth/`、`/_auth/app.js` 等）；
   - `POST /_auth/verify`：验证 CA 签名、证书有效期、吊销列表和
     `timestamp|AUTH_HOST` 的持有者签名；
   - 主站回调模式下的 `POST /_auth/exchange`。
4. 主站上的 `/_auth/complete` 由会话桥处理：它用
   `AUTH_BRIDGE_CREDENTIAL` 向 auth origin 交换一次性 code，验证返回的会话，
   再设置 host-only Cookie。
5. 资源请求只有在会话验证通过后才会进入 `FlatFilesModule`。资源模块只拿到
   `makeResourceReader()` 包装过的 reader，无法读取 `_auth/` 命名空间。

登录码和吊销列表保存在 Netlify Blobs。默认 store 使用强一致性，认证状态在
不同 Edge Function 实例间可见。`_auth/revoked.json` 不存在时被视为空吊销列表；
需要吊销证书时，在 Blobs store 中写入：

```json
{ "revoked": ["<certificate jti>"] }
```

资源目前来自 [`src/site.ts`](src/site.ts) 的内存 store，方便示例直接运行。
真实项目应替换成自己的 `ObjectStore`（例如继续使用 Netlify Blobs 适配器）：

```ts
const siteStore = createNetlifyBlobsObjectStore(
  getStore({ name: 'your-resources-store', consistency: 'strong' })
);
```

然后把 `createExampleGateway({ siteStore })` 中的 store 换掉，或者直接在
`src/runtime.ts` 的 `defaultSiteStore()` 里返回自己的 reader/writer。

## 4. 本地验证

仓库根目录的 Vitest 会覆盖这个示例的完整流程：

```bash
pnpm test
```

测试包括：未登录统一 404、零资源读取、面板托管、证书验证、一次性 code
交接、Cookie 属性、重放拒绝、预览域名拒绝，以及 Netlify Blobs 适配器。

如果想用 Netlify Dev 在本地跑 Edge Function：

```bash
cd examples/netlify
npx netlify-cli dev
```

需要先准备好 `.env`，并让 Netlify Dev 使用本地链接的站点。本地 Blobs 是
sandbox store，不会读到线上数据。

## 5. 部署注意事项

- **不要把 CA 私钥或 `SESSION_SIGNING_KEY` 交给资源模块。**
  平台入口负责组装 `RuntimeContext`；资源模块只看到资源 reader。
- **预览域名不可用**：`*.netlify.app` 会被 `BLOCKED_HOST_SUFFIXES` 拦截。
  需要测试时绑定自定义域名。
- **注销**：主站的 `POST /_auth/logout` 由会话桥清除 host-only Cookie；
  auth 面板的注销只影响 auth 域。
- **登录码的并发消费**：通用 `ObjectStore` 没有原子条件删除；多实例并发交换
  时，应注入带原子消费能力的 `LoginCodeStore`。
- **资源执行脚本**：生产环境推荐保持 `auth-origin` 拓扑，让可复用浏览器
  凭证与主站资源处于不同 origin。
- **环境变量只在 Function 运行时读取**：修改 Netlify 环境变量后需要重新部署，
  已运行的实例不会自动刷新配置。
