# Veilgate

Veilgate 是一组平台无关的 TypeScript 包，用来给网站或文件加一道认证门禁：**未登录时，所有受保护路径都返回逐字节一致的固定 404**；只有持有有效会话的请求才会进入资源解析流程。

登录方式可替换：核心只认部署自己签发的会话，用户名密码、OIDC、WebAuthn 或证书登录都可以作为 `LoginMethod` 接入。

> **范围说明**：Veilgate 只回答“是否登录”，不提供“哪个用户能访问哪个资源”的授权（ACL）。本仓库包含可复用库、测试套件和一个可直接运行的最小示例。

## 目录

- [核心特性](#核心特性)
- [快速开始](#快速开始)
- [使用指南](#使用指南)
  - [替换受保护网页](#替换受保护网页)
  - [接入自己的项目](#接入自己的项目)
  - [以 Git submodule 接入（不发布 npm）](docs/git-submodule.md)
  - [登录方法与登录面板](#登录方法与登录面板)
- [部署与配置](#部署与配置)
  - [推荐拓扑](#推荐拓扑)
  - [环境变量](#环境变量)
- [项目结构](#项目结构)
  - [包一览](#包一览)
  - [最小示例组成](#最小示例组成)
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

### 运行最小示例

```bash
pnpm install
pnpm example
```

`pnpm example` 会先构建全部包，再启动 [`examples/minimal`](examples/minimal)（不依赖任何外部服务）。终端会打印：

```text
Veilgate 最小示例已启动
  地址：      http://127.0.0.1:8787
  演示密码：  veilgate-demo
```

打开 <http://127.0.0.1:8787>，按以下顺序体验：

1. 首先看到固定的 404；点击页面上的“登录 / 刷新登录”进入认证面板。
2. 输入演示密码 `veilgate-demo`，点击“登录”。
3. 点击“返回受保护页面”，此时才会看到受保护主页。也可在认证面板注销后刷新主页，确认它重新变成 404。

> **本地演示的简化**：示例使用同源 `/_auth` 拓扑和 `http://127.0.0.1` 明文 HTTP，仅用于本地验证；会话签名密钥在每次启动时生成，重启后旧会话全部失效；页面和认证状态均在内存中，重启即清空；演示密码在服务端校验，不在浏览器保存任何可复用秘密。示例中的密码是公开的，**不要部署到公网**。可通过 `PORT` 和 `VEILGATE_DEMO_PASSWORD` 环境变量覆盖端口与密码。

## 使用指南

### 替换受保护网页

最简单的方式是直接修改示例的静态目录：

```text
examples/minimal/site/
├── index.html    # 登录后，/ 和 /index.html 都显示这个文件
└── style.css     # 登录后，/style.css 提供这个文件
```

1. 编辑 [`examples/minimal/site/index.html`](examples/minimal/site/index.html)，替换成你想要的 HTML。
2. 需要 CSS、JavaScript 或图片时，把文件放进 `site/`；例如 `site/app.js` 对应 `/app.js`，子目录按相同规则映射。
3. 重新运行 `pnpm example`，先登录，再查看自己的页面。

不需要改任何 TypeScript。示例启动时读取整个 `site/` 目录，并挂载为：

```ts
new FlatFilesModule({
  mount: '/',
  keyPrefix: 'site/',
  indexFile: 'index.html'
})
```

`indexFile` 让目录请求（如 `/` 或 `/sub/`）映射到 `index.html`。`site/` 里的每个文件都是“登录后公开”的资源：任何持有有效会话的人都能读取。**不要把密钥、`.env` 或私有数据放进这个目录**；如果需要按用户或按资源授权，需要另外设计 ACL。

### 接入自己的项目

最小示例把整条链路放在一个进程里。接入真实项目时，按下面四步替换各部分：

1. **实现登录方法**：实现 `LoginMethod.verifyLogin()`，或使用现成的适配器。登录方法只负责验证凭证并返回 `{ sub, jti, method }`，不能直接签发会话。
2. **选择存储与资源模块**：`ObjectStore` 提供对象的读/写/list 操作；`FlatFilesModule` 是最小的文件映射模块。核心提供内存存储 `MemoryObjectStore`，Cloudflare 包提供 R2 适配器。
3. **组装 `RuntimeContext`**：配置由环境变量或部署配置解析；认证运行时处理 `/_auth/*`，资源路由器处理登录后的请求。
4. **接入平台入口**：本地 Node 可用 [`examples/minimal/src/http.ts`](examples/minimal/src/http.ts) 这样的适配器；生产环境使用 Netlify 或 Cloudflare 包。各入口最终只调用 `handle(request, ctx)`。

核心接线如下，完整可运行版本见 [`examples/minimal/src/app.ts`](examples/minimal/src/app.ts)。以下代码假设作用域中已准备好 `env`、`login`、`authStore`、`siteStore`、`fetch`、`cache` 和 `log`：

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
并把 `packages/*` 纳入消费项目的 pnpm workspace。完整步骤、Netlify 配置和升级方式见
[`docs/git-submodule.md`](docs/git-submodule.md)。也可以用
[`scripts/setup-git-submodule.sh`](scripts/setup-git-submodule.sh) 自动完成 submodule 和
workspace 配置。

### 登录方法与登录面板

`@veilgate/auth` 提供 `/_auth/*` 路由、会话签发、注销和跨 origin 会话桥，但不限定登录方式。需要注意：**它默认内置的面板是给 `@veilgate/login-cert` 的证书登录用的**。如果使用其他 `LoginMethod`，需要像最小示例一样通过 `panelAssets` 传入自己的面板（HTML、JS、CSS），这也是 [`examples/minimal/panel`](examples/minimal/panel) 存在的原因。

`@veilgate/login-cert` 是可选的 Ed25519 证书登录适配器：浏览器持有私钥、管理员签发证书，登录时由浏览器签名、服务端验证。它不在最小示例的依赖里；示例采用服务端密码校验以减少外部依赖。

## 部署与配置

### 推荐拓扑

本地示例使用同源 `/_auth`，因为它不需要额外域名、最容易运行。**生产环境推荐独立 auth origin + 主站回调**：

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

完整可运行、可直接部署到 Netlify 的项目见 [`examples/netlify`](examples/netlify)：它使用 `@veilgate/login-cert`、同一站点绑定两个域名、Netlify Blobs 保存一次性登录码，并附带 [`examples/netlify/.env.example`](examples/netlify/.env.example)。

同源模式仍然可用，但只适合登录方式不在该 origin 保存可复用浏览器秘密、或明确禁止资源执行脚本的场景。最小示例的密码校验在服务端，因此在安全模型上说得通，但它仍只是本地演示。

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

## 项目结构

### 包一览

| 包 | 职责 |
|---|---|
| [`@veilgate/core`](packages/core) | 配置与拓扑校验、传输策略、路径分类、会话 JWT、统一 404、存储端口与键空间隔离、资源路由器、`handle()`。不依赖平台或存储供应商。 |
| [`@veilgate/auth`](packages/auth) | `/_auth/*` 路由、面板托管、登录方法接口、会话签发、一次性 code、主站会话桥。 |
| [`@veilgate/login-cert`](packages/login-cert) | 可选的 Ed25519 证书登录适配器与证书签发/验证工具。 |
| [`@veilgate/resources-flat`](packages/resources-flat) | 最小的扁平文件资源模块，支持安全路径映射和可选目录索引。 |
| [`@veilgate/platform-netlify`](packages/platform-netlify) | Netlify Edge Function 薄适配器。 |
| [`@veilgate/platform-cloudflare`](packages/platform-cloudflare) | Cloudflare Pages/Worker 薄适配器及 R2 对象存储适配器。 |
| [`@veilgate/example-minimal`](examples/minimal) | 可运行的密码登录示例和受保护网页。 |
| [`@veilgate/example-netlify`](examples/netlify) | 可部署到 Netlify 的最小示例：`login-cert`、`auth-origin` + `main-callback`、Netlify Blobs 登录码存储和 `.env.example`。 |

### 最小示例组成

[`examples/minimal`](examples/minimal) 的每个文件各司其职：

| 文件 | 作用 |
|---|---|
| [`src/app.ts`](examples/minimal/src/app.ts) | 组装配置、登录方法、认证运行时、资源存储、资源模块和 `RuntimeContext`。 |
| [`src/login.ts`](examples/minimal/src/login.ts) | 一个最小 `LoginMethod`：校验演示密码并返回登录主体。 |
| [`panel/`](examples/minimal/panel) | 自托管的登录面板（HTML/CSS/JS），通过 `panelAssets` 注入。 |
| [`site/`](examples/minimal/site) | 受保护的静态网页。 |
| [`src/http.ts`](examples/minimal/src/http.ts) | Node HTTP 与 Web `Request`/`Response` 之间的薄适配器。 |
| [`src/server.ts`](examples/minimal/src/server.ts) | 读取 `PORT`、`VEILGATE_DEMO_PASSWORD`，启动演示服务器。 |

示例中的一次登录过程：

1. 浏览器 POST `/_auth/verify`，请求体包含 `{ password, next }`。
2. `LoginMethod.verifyLogin()` 校验密码并返回 `{ sub, jti, method }`。
3. 认证运行时签发 Ed25519 签名的会话 JWT，写入 `HttpOnly` Cookie。
4. 浏览器带着 Cookie 请求 `/`，门禁验证会话后交给 `FlatFilesModule`，后者返回 `site/index.html`。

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
pnpm example      # 构建并启动本地的 http://127.0.0.1:8787 示例
```

测试覆盖路径编码和大小写边界、传输策略、统一 404、会话签名与 Cookie 属性、登录方法语义、一次性登录 code 的重放、面板 CSP、证书登录、存储键空间隔离、零资源读取、缓存与条件请求、R2 适配器、Netlify/Cloudflare 契约，以及最小示例的完整登录流程。

目前没有基于真实浏览器的 E2E 测试套件；示例的 HTTP 登录流程由集成测试覆盖。如果你要修改登录面板或运行在非本地环境，建议补充浏览器端验证。

## 安全边界与已知限制

- **404 只是隐藏**：它不替代授权；任何有效会话都能访问所有受保护资源，除非资源模块额外实现按用户授权。
- **存储和资源模块错误也会变成 404**：运维应看日志而不是 HTTP 状态码告警。日志只带类型化错误名，不带 Cookie、私钥或证书。
- **注销影响未来登录**：会话在有效期内仍可通过验证；吊销列表不会在每次资源请求时读取。需要更短窗口就缩短 `SESSION_MAX_AGE`。
- **`domain-cookie` 信任主域的全部子域**：优先使用 `main-callback` 的 host-only Cookie。
- **一次性 code 的并发消费**：通用对象存储没有条件删除；多实例并发交换时，应注入带原子消费的 `LoginCodeStore`。
- **登录 CSRF**：凭证登录不依赖 Cookie，但恶意站点仍可触发浏览器流程。对高价值应用增加 `Origin`/`Sec-Fetch-Site` 或显式 CSRF 策略。
- **资源内容隔离**：独立 auth origin 保护的是浏览器凭证，不是主域中运行脚本的页面；同一主域的资源之间仍共享会话。

尚未包含：细粒度 ACL、`@veilgate/platform-netlify` 中的生产对象存储适配器（[`examples/netlify`](examples/netlify) 提供了一个基于 Netlify Blobs 的 `ObjectStore` 适配器）、case/版本资源模块，以及完整的浏览器 E2E 测试。
