# Netlify 示例：用证书登录保护一个网站

这个例子把 Veilgate 部署到 Netlify：一个站点绑定两个自定义域名，一个放受保护的网页，一个放证书登录面板。未登录时，主域名下所有受保护路径都返回同一份 404，看不出页面是否存在，也看不到登录入口。

登录用的是 Ed25519 客户端证书：浏览器导入演示私钥和证书，签名证明自己持有私钥，服务端只校验签名和 CA 公钥。一次性登录码和证书吊销列表存在 Netlify Blobs 里。受保护的示例页面内置在代码中，不需要额外准备存储。

部署好之后会是这样：

| 地址 | 用途 |
| --- | --- |
| `https://www.example.com`（`PUBLIC_HOST`） | 受保护的网页；未登录一律 404 |
| `https://auth.example.com`（`AUTH_HOST`） | `/_auth/` 登录面板以及登录、注销接口 |

登录入口只在 `AUTH_HOST` 上，主站既没有登录页，也不会在未登录响应里提示怎么登录。这个拓扑适合主站页面会执行脚本的场景，因为可复用的浏览器凭证与主站不在同一个 origin。

## 准备

- Node.js 20 或更高版本，以及 pnpm
- 一个 Netlify 站点
- 两个指向该站点的自定义域名，例如 `www.example.com` 和 `auth.example.com`，都配好 HTTPS

> Netlify 的 `*.netlify.app` 预览域名会被 Veilgate 主动拒绝，不能直接用默认域名试用，必须绑定自己的域名。

## 部署步骤

### 1. 生成演示凭据

在仓库根目录执行：

```bash
pnpm install
pnpm build
pnpm --filter @veilgate/example-netlify credentials
```

`pnpm build` 会先编译脚本依赖的 `@veilgate/*` 包；最后一条命令在 `examples/netlify/.veilgate-demo/` 下生成这些文件（已被 `.gitignore` 忽略）：

| 文件 | 用途 |
| --- | --- |
| `env.txt` | 要填进 Netlify 环境变量的 5 个值 |
| `user-private.pem`、`user-certificate.txt` | 登录时粘贴到面板里的演示用户私钥和证书 |
| `ca-private.pem`、`ca-public.pem` | CA 密钥对；**私钥只留在本地**，Netlify 只需要公钥 |
| `session-private.pem`、`session-public.pem`、`bridge-credential.txt` | 会话签名密钥和服务端交换凭证；对应的值已包含在 `env.txt` 中 |

重复运行脚本会沿用原来的 CA、会话密钥和交换凭证，只重新签发一份新的用户私钥和证书。

### 2. 导入 Netlify 站点

在 Netlify 新建站点，选择导入这个 Git 仓库，并设置：

- **Base directory**：留空，保持仓库根目录。
- **Package directory**：填 `examples/netlify`。这是 pnpm monorepo，依赖必须在根目录安装，才能解析 `workspace:*` 和根目录的 `pnpm-lock.yaml`。

构建命令、发布目录和 Edge Functions 目录已经写在 [`netlify.toml`](netlify.toml) 里，不用在 Netlify 页面重复填写；里面的路径都相对仓库根目录，Node 版本固定为 22。

### 3. 配置环境变量

在站点设置 → Environment variables 中填入变量，作用域至少包含 **Production** 和 **Functions**，否则 Edge Function 运行时读不到。

先用你自己的两个域名填好拓扑：

```dotenv
PUBLIC_HOST=www.example.com
AUTH_HOST=auth.example.com
AUTH_MODE=auth-origin
SESSION_HANDOFF=main-callback
```

再把 `.veilgate-demo/env.txt` 里的 5 个值原样复制进去：

| 变量 | 说明 |
| --- | --- |
| `SESSION_SIGNING_KEY` | 仅在 auth 域使用的会话签名私钥 |
| `SESSION_VERIFY_KEYS` | 主站验证会话用的公钥 |
| `VEILGATE_CA_PUBLIC_KEY` | 校验用户证书用的 CA 公钥 |
| `VEILGATE_EXPECTED_ISSUER` | 证书签发者的固定值，演示脚本签发的是 `veilgate-ca` |
| `AUTH_BRIDGE_CREDENTIAL` | 主站向 auth 域换取会话时使用的服务端凭证 |

完整模板和可选变量见 [`.env.example`](.env.example)。其中 `AUTH_STATE_STORE` 可以指定存放登录码和吊销列表的 Netlify Blobs store，默认是 `veilgate-auth`。

> **不要把 `ca-private.pem` 上传到 Netlify。** 站点只需要 CA 公钥。

### 4. 绑定域名并部署

在站点的域名管理页，把 `PUBLIC_HOST` 和 `AUTH_HOST` 都绑定到**同一个**站点，等 HTTPS 证书签发完成，再触发一次部署。

两个域名由同一个 catch-all Edge Function 处理；哪个域名扮演什么角色只来自上面的环境变量，不取自请求的 `Host` 头。

## 试一下登录

1. 打开 `https://<AUTH_HOST>/_auth/`（直接打开 `https://<AUTH_HOST>/` 也会跳转到面板），看到 Veilgate 认证面板。
2. 把 `.veilgate-demo/user-private.pem` 和 `.veilgate-demo/user-certificate.txt` 的内容分别粘贴到面板里，点击“登录 / 刷新登录”。
3. 面板会给出一次性登录码和“完成主站登录”链接。点击链接，主站会设置仅对本域名有效的 `__Host-` 会话 Cookie。
4. 打开 `https://<PUBLIC_HOST>/`，就能看到内置的受保护页面（`/style.css` 也可访问）。

不带 Cookie 访问主站的受保护路径时，无论文件存在与否，看到的都是同一份 404；带上有效 Cookie 后，受保护资源才会返回。

- **auth 域根路径**：`https://<AUTH_HOST>/` 和 `/index.html` 会 302 到 `/_auth/`，并保留查询参数；主站根路径不受影响。这个重定向通过传输和 host 校验后才生效，HTTP、预览域名和主站仍按原有策略处理。
- **注销**：向 `https://<PUBLIC_HOST>/_auth/logout` 发 POST 请求会清掉主站 Cookie；auth 面板上的注销只影响 auth 域，不影响主站会话。
- **私钥存在浏览器里**：导入后私钥会以不可导出的 `CryptoKey` 保存在 auth 域的 IndexedDB，每台设备/每个浏览器需要各导入一次。重新运行凭据脚本生成新用户密钥后，也要重新导入。

## 改成自己的站点

示例的受保护页面定义在 [`src/site.ts`](src/site.ts) 的 `PROTECTED_SITE` 中，目前只有 `site/index.html` 和 `site/style.css`。改完执行：

```bash
pnpm --filter @veilgate/example-netlify build
```

再重新部署即可。

要发布真实资源，把 [`src/runtime.ts`](src/runtime.ts) 里的 `defaultSiteStore()` 换成自己的 `ObjectStore`。比如继续用 Netlify Blobs，只是换一个 store：

```ts
import { getStore } from '@netlify/blobs';
import { createNetlifyBlobsObjectStore } from './netlify-blobs.js';

function defaultSiteStore() {
  return createNetlifyBlobsObjectStore(
    getStore({ name: 'your-resources-store', consistency: 'strong' })
  );
}
```

登录状态用的 store（`AUTH_STATE_STORE`）和资源 store 是分开的。需要吊销某张用户证书时，在登录状态 store 中写入 `_auth/revoked.json`：

```json
{ "revoked": ["<certificate jti>"] }
```

文件不存在表示没有吊销记录。

主要文件：

| 文件 | 作用 |
| --- | --- |
| [`netlify.toml`](netlify.toml) | 构建命令、发布目录、Edge Function 路由 |
| [`netlify/edge-functions/gateway.ts`](netlify/edge-functions/gateway.ts) | Netlify 入口，加载编译好的 `dist/gateway.js`；改源码后需先 `pnpm build` |
| [`src/gateway.ts`](src/gateway.ts)、[`src/runtime.ts`](src/runtime.ts) | 按环境变量组装 Veilgate 运行时并在同一 isolate 内复用；`src/gateway.ts` 还负责 auth 域根路径到面板的 302 |
| [`src/netlify-blobs.ts`](src/netlify-blobs.ts) | Netlify Blobs 到 Veilgate `ObjectStore` 的适配器 |
| [`src/site.ts`](src/site.ts) | 内置的受保护页面 |
| [`scripts/create-demo-credentials.mjs`](scripts/create-demo-credentials.mjs) | 生成演示凭据和 `env.txt` |
| [`public/index.html`](public/index.html) | Netlify 发布目录的占位文件；所有请求实际由 Edge Function 处理 |

## 测试和本地调试

在仓库根目录运行完整流程测试（未登录统一 404、证书登录、一次性登录码交接、Cookie 属性、重放拦截、Netlify Blobs 适配器）：

```bash
pnpm test
```

想用 Netlify Dev 在本地跑 Edge Function，先在本目录准备 `.env`（可参考 [`.env.example`](.env.example)），并让 Netlify CLI 链接到已配置的站点：

```bash
cd examples/netlify
npx netlify-cli dev
```

本地 Blobs 是 sandbox store，读写不到线上数据；预览域名依然会被拦截，完整登录流程建议在绑定好自定义域名的部署上验证。

## 注意事项

- 修改 Netlify 环境变量后需要重新部署，运行中的 Edge Function 不会自动刷新配置。
- 不要把 CA 私钥或会话签名私钥交给资源存储或前端代码。
- 一次性登录码通过通用 `ObjectStore` 消费，没有原子条件删除；多实例并发交换时，应注入带原子消费能力的 `LoginCodeStore`。

想了解 Veilgate 的整体设计与安全边界，见仓库根目录的 [README](../../README.md)；想把本示例复制到独立项目并直接通过 pnpm workspace 接入，见 [Git submodule 接入指南](../../docs/git-submodule.md)。
