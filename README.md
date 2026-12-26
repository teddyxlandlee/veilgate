# Veilgate

Veilgate 是一组平台无关的 TypeScript 包，用来给网站或文件加一道认证门禁：**未登录时，所有受保护路径都返回逐字节一致的固定 404**；只有持有有效会话的请求才会进入资源解析流程。

登录方式可替换：核心只认部署自己签发的会话，用户名密码、OIDC、WebAuthn 或证书登录都可以作为 `LoginMethod` 接入。

> **范围说明**：Veilgate 只回答“是否登录”，不提供“哪个用户能访问哪个资源”的授权（ACL）。本仓库包含可复用库、测试套件、[运维 CLI](packages/ops-cli)，以及 [Cloudflare Pages 生产示例](examples/cloudflare)、[Netlify Edge Functions 生产示例](examples/netlify) 和仅供本地体验的 [最小示例](examples/minimal)。

## 目录

- [核心特性](#核心特性)
- [快速开始](#快速开始)
- [使用指南](#使用指南)
  - [提供受保护资源](#提供受保护资源)
  - [Aliyun OSS 适配器](#aliyun-oss-适配器)
  - [缓存、ETag 与条件请求](#缓存etag-与条件请求)
  - [接入自己的项目](#接入自己的项目)
  - [以 Git submodule 接入（不发布 npm）](docs/git-submodule.md)
  - [登录方法与登录面板](#登录方法与登录面板)
- [部署与配置](#部署与配置)
  - [推荐拓扑](#推荐拓扑)
  - [环境变量](#环境变量)
- [项目结构](#项目结构)
  - [包一览](#包一览)
  - [请求生命周期](#请求生命周期)
- [开发与测试](#开发与测试)
- [安全边界与已知限制](#安全边界与已知限制)

## 核心特性

- **统一 404 遮蔽**：文件不存在、Cookie 无效、会话过期、方法不允许、资源模块报错或存储不可用，对客户端返回的都是同一份响应，避免泄露资源的存在性。
- **先验会话，再读资源**：会话验证通过之前，资源存储与资源模块完全不会被访问。
- **可组合的架构**：`@veilgate/core` 不依赖平台、登录方式或存储供应商；认证、登录、资源映射与平台入口均可独立替换。

## 快速开始

### 环境要求

- Node.js 20 或更高版本
- pnpm

### 安装与构建

```bash
pnpm install
pnpm build
```

仓库目前不发布 npm 包；接入自己的项目时，请使用 [Git submodule + pnpm workspace](docs/git-submodule.md)，或把需要的 `packages/*` 直接纳入自己的 workspace。

### 只在本地看一眼效果

```bash
pnpm example
```

启动 [`examples/minimal`](examples/minimal)：打开 <http://127.0.0.1:8787>，输入演示密码 `veilgate-demo` 登录后即可看到受保护页面。它用同源 `/_auth`、明文 HTTP 和内存存储，只用于本地体验，**不要部署到公网**。操作细节见 [它的 README](examples/minimal/README.md)。

## 使用指南

### 提供受保护资源

受保护资源由 `ObjectStore` 提供，经资源模块映射成 URL。会话验证通过之前，资源存储完全不会被读取；验证通过后，`ResourceRouter` 才会调用资源模块。

`FlatFilesModule` 是最常用的文件映射模块，把对象键前缀下的内容挂到某个路径：

```ts
new FlatFilesModule({
  mount: '/',
  keyPrefix: 'site/',
  indexFile: 'index.html'
})
```

`indexFile` 让目录请求（如 `/` 或 `/sub/`）映射到 `index.html`。存储里的每个资源都是“登录后公开”：任何持有有效会话的人都能读取。**不要把密钥、`.env` 或私有数据放进资源存储**；如果需要按用户或按资源授权，需要另外设计 ACL。

对象存储适配器是 `ObjectStore` 端口的具体实现：核心提供 `MemoryObjectStore`，Cloudflare 包提供 R2 适配器，[`@veilgate/storage-aliyun-oss`](packages/storage-aliyun-oss) 提供 Aliyun OSS 适配器。换成自己的存储时，只需要实现 `ObjectReader` 与 `ObjectWriter`，无需改核心代码。

如果是纯本地体验，也可以直接编辑 [`examples/minimal/site/`](examples/minimal/site) 后重启 `pnpm example`。

### Aliyun OSS 适配器

[`@veilgate/storage-aliyun-oss`](packages/storage-aliyun-oss) 实现 `ObjectStore`，不依赖 `ali-oss`、平台全局或 Node 内置模块，只用 `fetch` 和 WebCrypto 实现 OSS V4（`OSS4-HMAC-SHA256`）签名。

```ts
import { createAliyunOssObjectStore } from '@veilgate/storage-aliyun-oss';

const siteStore = createAliyunOssObjectStore({
  region: 'oss-cn-shanghai',
  bucket: 'my-bucket',
  credentials: {
    accessKeyId: env.OSS_ACCESS_KEY_ID,
    accessKeySecret: env.OSS_ACCESS_KEY_SECRET,
    ...(env.OSS_SECURITY_TOKEN ? { securityToken: env.OSS_SECURITY_TOKEN } : {})
  },
  // 可选：加速端点或测试端点；region 仍用于签名。
  // endpoint: 'https://oss-accelerate.aliyuncs.com'
});
```

- `region` 可传端点标签（`oss-cn-shanghai`）或 region ID（`cn-shanghai`）；签名 scope 始终使用去掉 `oss-` 前缀的 region ID。
- 寻址固定为 virtual-hosted 风格（`<bucket>.<region>.aliyuncs.com`）；`endpoint` 只替换服务端点，不会改变 bucket 寻址或签名 region。
- `x-oss-content-sha256` 固定为 `UNSIGNED-PAYLOAD`；`put` 的 `cacheControl` 透传为 `Cache-Control` 请求头；`list(prefix)` 在内部完成 `ListObjectsV2` 的 continuation-token 分页。
- `ObjectReader.head()` 发 `HEAD`，`get()`/`stream()` 发 `GET`；每次请求在发送前重新签名，签名和 `fetch` 共用同一个 method，不缓存或复用跨 method 的已签名请求。适配器同时设置 `cache: 'no-store'` 与 `redirect: 'manual'`，避免平台缓存合并 GET/HEAD 或重定向改变 method。不要把签名请求指向会改写 HTTP 方法的 CDN 或代理；应使用 OSS 直连端点或 accelerate 端点。
- 错误按端口归一化：`404` 或 `NoSuchKey` → `ObjectNotFoundError`，其余 → `ObjectStoreUnavailableError`；错误消息只保留状态码、OSS 错误码或错误名，不包含 AccessKey、SecurityToken、签名或响应正文。

### 缓存、ETag 与条件请求

缓存策略由资源模块在 `Resolution` 上逐响应声明，唯一产出点是 `packages/core/src/gate.ts` 与 `cache.ts`。没有部署级 env 全局开关：`immutable` 和长缓存是对具体字节的声明，不应该用一个全局变量影响全站。核心始终强制 `private` 与 `Vary: Cookie`，统一 404 始终 `no-store` 且没有 ETag，鉴权失败不会进入表示层。

`FlatFilesModule` 可以直接设置：

```ts
new FlatFilesModule({
  mount: '/',
  keyPrefix: 'site/',
  indexFile: 'index.html',
  cachePolicy: { maxAgeSeconds: 3600, staleWhileRevalidateSeconds: 60 },
  etag: 'content'
})
```

`cachePolicy` 的取值：

- 省略或 `'revalidate'`：`private, no-cache`。
- `'immutable'`：`private, max-age=31536000, immutable`。
- 结构化值 `{ maxAgeSeconds, immutable?, staleWhileRevalidateSeconds? }`：`maxAgeSeconds` 必须是 1 到 31536000 的整数，`immutable` 与 `staleWhileRevalidateSeconds` 不能同时使用。完整响应头仍由 core 生成，不接受原始 `Cache-Control` 字符串，也不提供 `public` 或 `s-maxage`。

`etag` 的取值：

- `'content'`（默认）：对实际要发送的字节计算 `"vg-<sha256[:32]>"`；可靠，与存储适配器无关，但即使命中 `If-None-Match` 返回 304，也必须先读取对象正文。
- `'stored'`：显式信任 `ObjectStore` 返回的 ETag，具体请求路径：
  - `HEAD`，或带 `If-None-Match` 的 GET：先 `head()`。若提供方 ETag 可用，条件匹配时直接返回 304；`HEAD` 且条件不匹配时直接返回带 `Content-Length` 的 200。两种情况都不读对象正文，否则继续读正文。
  - 不带 `If-None-Match` 的普通 GET：仍会 `get()` 读取对象正文，但直接使用 `get()` 返回的 ETag，只省去内容哈希计算，不省对象读取。
  - `head()` 或 `get()` 缺失 ETag、或值不安全时，自动回退到内容哈希。
  - 核心采用前会用 `normalizeStoredEtag()` 检查：长度不超过 256，去掉首尾引号，允许 `W/` 弱标签并统一加引号，拒绝含引号、逗号或控制字符的值（逗号会破坏 `If-None-Match` 列表解析）。
  - 只有确认适配器的 ETag 能代表当前字节表示时才启用；例如 Aliyun OSS 分片上传对象的 ETag 不是全文哈希，此类场景应使用 `'content'`（详见 [`packages/storage-aliyun-oss/README.md`](packages/storage-aliyun-oss/README.md#etag-and-the-stored-mode)）。
- `'none'`：不发送 ETag，也不处理 `If-None-Match`，不会产生 304。

`Resolution.cacheKey` 与 `RuntimeContext.cache` 目前仍保留为未启用的设计缝：gate 不读取它们。若要让鉴权后的对象缓存真正跳过对象存储，需要单独设计缓存键、失效以及按会话/租户隔离的规则；本轮不把缓存正文引入门禁路径。

### 接入自己的项目

按下面四步把 Veilgate 接进自己的项目。下面的代码只展示接线方式；登录方式、存储、域名拓扑和平台入口都需要由你的项目自己选择。

1. **实现登录方法**：实现 `LoginMethod.verifyLogin()`，或使用现成的适配器。登录方法只负责验证凭证并返回 `{ sub, jti, method }`，不能直接签发会话。
2. **选择存储与资源模块**：`ObjectStore` 提供对象的读/写/list 操作；`FlatFilesModule` 是最小的文件映射模块。核心提供内存存储 `MemoryObjectStore`，Cloudflare 包提供 R2 适配器，Aliyun OSS 包提供 OSS 适配器。
3. **组装 `RuntimeContext`**：配置由环境变量或部署配置解析；认证运行时处理 `/_auth/*`，资源路由器处理登录后的请求。
4. **接入平台入口**：生产环境使用 [`@veilgate/platform-netlify`](packages/platform-netlify) 或 [`@veilgate/platform-cloudflare`](packages/platform-cloudflare)；本地 Node 可自行写一层 `node:http` 到 Web `Request`/`Response` 的转换。各入口最终只调用 `handle(request, ctx)`。

核心接线如下。以下代码假设作用域中已准备好 `env`、`login`、`authStore`、`siteStore`、`fetch`、`cache` 和 `log`：

```ts
import {
  handle,
  makeResourceReader,
  parseVerifyKeys,
  ResourceRouter,
  resolveDeploymentConfig,
  type RuntimeContext
} from '@veilgate/core';
import {
  createAuthBridgeFromEnv,
  createAuthRuntimeFromEnv
} from '@veilgate/auth';
import { FlatFilesModule } from '@veilgate/resources-flat';

const config = resolveDeploymentConfig(env, {
  credentialCustody: login.credentialCustody
});
const auth = createAuthRuntimeFromEnv({
  env,
  config,
  login,
  authReader: authStore,
  authWriter: authStore
});
const authBridge = config.topology.mode === 'auth-origin'
  ? createAuthBridgeFromEnv({ env, config })
  : undefined;

const ctx: RuntimeContext = {
  config,
  env,
  secret: (name) => env[name],
  fetch,
  now: () => Math.floor(Date.now() / 1000),
  cache,
  log,
  sessionVerifyKeys: parseVerifyKeys(env.SESSION_VERIFY_KEYS),
  resourceReader: makeResourceReader(siteStore),
  resourceRouter: new ResourceRouter([
    new FlatFilesModule({
      mount: '/',
      keyPrefix: 'site/',
      indexFile: 'index.html'
    })
  ]),
  auth,
  ...(authBridge ? { authBridge } : {})
};

const response = await handle(request, ctx);
```

`createAuthRuntimeFromEnv()` 读取 `SESSION_SIGNING_KEY`；门禁与主站会话桥只接收 `SESSION_VERIFY_KEYS` 中的公钥。**不要把签名私钥传给资源模块或平台入口。**

如果不想把 `@veilgate/*` 发布到 npm，可以把 Veilgate 作为 Git submodule 引入消费项目，
并把 `packages/*` 纳入消费项目的 pnpm workspace。完整步骤、构建与升级方式见
[`docs/git-submodule.md`](docs/git-submodule.md)。也可以用
[`scripts/setup-git-submodule.sh`](scripts/setup-git-submodule.sh) 自动完成 submodule 和
workspace 配置；想把已有工作区一键套用成 Cloudflare Pages + Aliyun OSS + 证书登录方案，
可用 [`scripts/apply-cloudflare-example.sh`](scripts/apply-cloudflare-example.sh)；
Netlify Edge Functions + Aliyun OSS + 证书登录方案可用
[`scripts/apply-netlify-example.sh`](scripts/apply-netlify-example.sh)。

### 登录方法与登录面板

`@veilgate/auth` 提供 `/_auth/*` 路由、会话签发、注销和跨 origin 会话桥，但不限定登录方式。`@veilgate/login-cert` 是可选的 Ed25519 证书登录适配器：浏览器持有私钥、管理员签发证书，登录时由浏览器签名、服务端验证。**默认内置的面板是为证书登录准备的**。

如果使用其他 `LoginMethod`，需要通过 `panelAssets` 传入自己的面板（HTML、JS、CSS）；自定义面板的最小写法见 [`examples/minimal/panel`](examples/minimal/panel)。

## 部署与配置

### 推荐拓扑

**生产环境推荐独立 auth origin + 主站回调**：

```text
main.example                           auth.main.example
  /...              门禁 + 资源          /_auth/            认证面板与登录接口
  /_auth/complete   会话桥：消费 code     /_auth/verify      凭证校验
  /_auth/logout     会话桥：清除 Cookie   /_auth/exchange    服务端 code 交换
                                       /...               固定 404
```

- 认证面板和可复用浏览器凭证放在独立子域，主域页面带脚本时不会与它们共享 origin。
- 主站 `/_auth/complete` 收到一次性登录 code 后，由服务端到 auth origin 交换会话，再设置 host-only 的 `__Host-` Cookie。
- 门禁只验证会话，不验证用户证书，也不读取吊销列表。
- 使用 `AUTH_MODE=auth-origin`、`SESSION_HANDOFF=main-callback`；`domain-cookie` 仅作为旧部署的兼容选项，会把主域的所有子域纳入信任范围。

同源模式仍然可用，但只适合登录方式不在该 origin 保存可复用浏览器秘密、或明确禁止资源执行脚本的场景。

### 环境变量

| 变量 | 说明 |
|---|---|
| `PUBLIC_HOST` | 主站 host，必填；不能从请求的 `Host` 头推导。 |
| `AUTH_HOST` | `auth-origin` 模式必填；同源模式下等于 `PUBLIC_HOST`。 |
| `AUTH_MODE` | `auth-origin`（默认）或 `same-origin`。 |
| `SESSION_HANDOFF` | `main-callback`（默认）或 `domain-cookie`。 |
| `AUTH_BRIDGE_CREDENTIAL` | 主站桥调用 auth origin 的 `/_auth/exchange` 时使用的服务端凭证。 |
| `SESSION_SIGNING_KEY` | 仅在 auth 使用的私钥，支持 PEM、base64(PEM) 或 `{ "key": "...", "kid": "..." }`。 |
| `SESSION_VERIFY_KEYS` | 门禁和主站桥使用的公钥集合，JSON 数组或单个公钥。 |
| `SESSION_COOKIE_NAME` | 默认 `__Host-veilgate_session`（host-only）或 `__Secure-veilgate_session`（`domain-cookie`）。 |
| `SESSION_MAX_AGE` | 会话有效期（秒），默认 `86400`。 |
| `SESSION_NOW_TOLERANCE` | 时间容差（秒），默认 `30`。 |
| `RESOURCES_MAY_EXECUTE_SCRIPTS` | 默认 `true`；只有部署确实禁止资源执行脚本时才设为 `false`。 |
| `BLOCKED_HOST_SUFFIXES` | 额外的预览/部署域名后缀，例如 `.netlify.app,.pages.dev`。 |
| `AUTH_ORIGIN` / `PUBLIC_ORIGIN` | 可选的绝对 origin 断言，必须与配置的 host 完全一致。 |

证书登录适配器的 CA 公钥、吊销列表等参数由该适配器自己的选项提供，不属于核心环境变量。

Aliyun OSS 适配器的 `region`、`bucket`、`credentials` 与可选 `endpoint` 也由
`createAliyunOssObjectStore()` 的选项提供，不属于核心环境变量；部署时可以自行从
`OSS_REGION`、`OSS_BUCKET`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`、
`OSS_SECURITY_TOKEN`、`OSS_ENDPOINT` 等变量组装这些选项。

## 项目结构

### 包一览

| 包 | 职责 |
|---|---|
| [`@veilgate/core`](packages/core) | 配置与拓扑校验、传输策略、路径分类、会话 JWT、统一 404、存储端口与键空间隔离、资源路由器、`handle()`。不依赖平台或存储供应商。 |
| [`@veilgate/auth`](packages/auth) | `/_auth/*` 路由、面板托管、登录方法接口、会话签发、一次性 code、主站会话桥。 |
| [`@veilgate/login-cert`](packages/login-cert) | 可选的 Ed25519 证书登录适配器与证书签发/验证工具。 |
| [`@veilgate/resources-flat`](packages/resources-flat) | 最小的扁平文件资源模块，支持安全路径映射、可选目录索引，以及逐资源的 cache/ETag 选项。 |
| [`@veilgate/platform-netlify`](packages/platform-netlify) | Netlify Edge Function 薄适配器。 |
| [`@veilgate/platform-cloudflare`](packages/platform-cloudflare) | Cloudflare Pages/Worker 薄适配器及 R2 对象存储适配器。 |
| [`@veilgate/storage-aliyun-oss`](packages/storage-aliyun-oss) | 无 SDK 依赖的 Aliyun OSS 对象存储适配器，使用 WebCrypto 实现 OSS V4 签名。 |
| [`@veilgate/ops-cli`](packages/ops-cli) | Node-only 运维工具：CA/证书签发与吊销、部署 env 导出、Aliyun OSS 数据上传；默认状态留在工作区内。 |
| [`@veilgate/example-runtime`](packages/example-runtime) | 生产示例共用的、由环境变量驱动的运行时组装（Aliyun OSS + 证书登录 + 扁平文件资源）；不是核心 API。 |
| [`@veilgate/example-cloudflare`](examples/cloudflare) | 开箱即用的 Cloudflare Pages Functions + Aliyun OSS + 证书登录示例，仅改配置、不改代码。 |
| [`@veilgate/example-netlify`](examples/netlify) | 开箱即用的 Netlify Edge Functions + Aliyun OSS + 证书登录示例，仅改配置、不改代码。 |
| [`@veilgate/example-minimal`](examples/minimal) | 仅用于本地体验的密码登录演示，同源 `/_auth`、内存存储。 |

### 请求生命周期

所有平台入口最终都调用 `handle(request, ctx)`，并按固定顺序处理：

1. 传输策略检查与 host 角色判定（均来自静态配置，不信任请求头）。
2. 路径分类：auth origin 仅处理 `/_auth/*`；主站 `/_auth/*` 交给认证运行时或会话桥，绝不落入资源路由。
3. 会话验证：仅使用公钥验证 `iss`、`aud` 与有效期；未通过则直接返回统一 404。
4. 资源解析与读取：仅对 `GET`/`HEAD` 生效，通过 `makeResourceReader` 限定键空间后读取对象或生成响应。
5. 任何异常或非法结果都被捕获并记录类型化错误名，响应仍是同一份统一 404。

## 开发与测试

```bash
pnpm test         # 构建全部包并运行测试
pnpm build        # 只构建
pnpm test:unit    # 不重新构建，直接运行 vitest
pnpm clean        # 清理 dist 与增量编译信息
pnpm example      # 构建并启动本地体验示例 http://127.0.0.1:8787
pnpm ops -- help  # 查看证书管理、env 导出、OSS 上传工具
```

测试覆盖路径编码和大小写边界、传输策略、统一 404、会话签名与 Cookie 属性、登录方法语义、一次性登录 code 的重放、面板 CSP、证书登录、存储键空间隔离、零资源读取、缓存与条件请求、R2 适配器、Aliyun OSS V4 适配器、Netlify/Cloudflare 契约、运维 CLI 状态/密钥边界，以及最小示例、Cloudflare Pages 示例与 Netlify Edge Functions 示例的完整登录流程。

目前没有基于真实浏览器的 E2E 测试套件；示例的 HTTP 登录流程由集成测试覆盖。如果你要修改登录面板或运行在非本地环境，建议补充浏览器端验证。

## 安全边界与已知限制

- **404 只是隐藏**：它不替代授权；任何有效会话都能访问所有受保护资源，除非资源模块额外实现按用户授权。
- **存储和资源模块错误也会变成 404**：运维应看日志而不是 HTTP 状态码告警。日志只带类型化错误名，不带 Cookie、私钥或证书。
- **注销影响未来登录**：会话在有效期内仍可通过验证；吊销列表不会在每次资源请求时读取。需要更短窗口就缩短 `SESSION_MAX_AGE`。
- **`domain-cookie` 信任主域的全部子域**：优先使用 `main-callback` 的 host-only Cookie。
- **一次性 code 的并发消费**：通用对象存储没有条件删除；多实例并发交换时，应注入带原子消费的 `LoginCodeStore`。
- **登录 CSRF**：凭证登录不依赖 Cookie，但恶意站点仍可触发浏览器流程。对高价值应用增加 `Origin`/`Sec-Fetch-Site` 或显式 CSRF 策略。
- **资源内容隔离**：独立 auth origin 保护的是浏览器凭证，不是主域中运行脚本的页面；同一主域的资源之间仍共享会话。

尚未包含：细粒度 ACL、case/版本资源模块、完整的浏览器 E2E 测试，以及更多对象存储适配器。平台包只负责运行时入口；对象存储请使用 R2、Aliyun OSS 适配器，或自行实现 `ObjectStore`。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。
