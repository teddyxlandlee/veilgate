# Veilgate 最小示例：本地跑起来的密码登录

这个例子用最少的代码把 Veilgate 跑起来，不需要数据库、对象存储或任何外部服务。启动后访问 `http://127.0.0.1:8787`，未登录时看到的都是同一份 404；用演示密码登录后，才会显示受保护的网页。

它适合两件事：最快体验 Veilgate 的“先验会话、再读资源”，以及作为把 Veilgate 接进自己项目的起点。使用同源 `/_auth` 拓扑和演示密码，**只能本地演示，不要部署到公网**。

## 运行

需要 Node.js 20 或更高版本，以及 pnpm。

在仓库根目录执行：

```bash
pnpm install
pnpm example
```

`pnpm example` 会先构建所有包，再启动本示例。终端会打印：

```text
Veilgate 最小示例已启动
  地址：      http://127.0.0.1:8787
  演示密码：  veilgate-demo
  使用：      访问 / → 点击登录 → 输入密码 → 点击“返回受保护页面”
  说明：      这是本地演示，不要直接部署到公网。
```

依赖包构建好后，也可以只构建并启动本示例：

```bash
pnpm --filter @veilgate/example-minimal build
pnpm --filter @veilgate/example-minimal start
```

端口和密码可以用环境变量覆盖：`PORT=9000 VEILGATE_DEMO_PASSWORD=my-secret pnpm example`。

## 体验一下

1. 打开 <http://127.0.0.1:8787>，看到的是固定 404 页面，上面有“登录 / 刷新登录”链接。页面上没有受保护内容，也看不出 `/` 和 `/does-not-exist` 有什么区别。
2. 点击链接进入 `/_auth/` 认证面板，输入演示密码 `veilgate-demo`，点击“登录”。成功后浏览器会写入会话 Cookie。
3. 点击“返回受保护页面”，就能看到 `site/index.html`；`/style.css` 等资源也可以正常访问。
4. 点击页面上的“打开认证面板 / 退出登录”，再点“注销当前会话”，然后刷新主页，它又会变回那份 404。

## 换成自己的网页

受保护页面放在 [`site/`](site) 目录里。编辑 [`site/index.html`](site/index.html) 或 [`site/style.css`](site/style.css)，也可以在目录下新增 CSS、JS、图片或子目录，然后重启示例就能看到变化：

- `/` 对应 `site/index.html`，`/style.css` 对应 `site/style.css`，子目录按同样规则映射。
- 目录请求（如 `/sub/`）会映射到该目录下的 `index.html`。

不需要改任何 TypeScript。示例启动时读取整个 `site/` 目录，挂载为 `FlatFilesModule`。

`site/` 里的每个文件都是“登录后公开”：任何持有有效会话的人都能读取，**不要把密钥、`.env` 或私有数据放进去**。如果需要按用户或按资源授权，要另外实现 ACL。

## 换成自己的登录方式

登录分两部分，都在本目录里，可以直接照着改：

- [`src/login.ts`](src/login.ts)：实现 `LoginMethod.verifyLogin()`，校验凭证并返回 `{ sub, jti, method }`。示例用固定密码做演示，密码在服务端校验，浏览器不保存可复用秘密。
- [`panel/`](panel)：自托管的登录面板（HTML/CSS/JS）。改登录方式时连同这里一起替换，由 [`src/app.ts`](src/app.ts) 通过 `panelAssets` 注入。

> `@veilgate/auth` 内置的默认面板是给 `@veilgate/login-cert` 的证书登录用的，所以换成其他 `LoginMethod` 时需要提供自己的面板。完整的接线代码见 [`src/app.ts`](src/app.ts)，可以直接复制修改。

想看生产环境需要自己组装的部分（独立 auth 域名、证书登录、平台入口与对象存储），见仓库根目录 [README](../../README.md) 的“接入自己的项目”和“推荐拓扑”。

## 文件一览

| 文件 | 作用 |
| --- | --- |
| [`src/app.ts`](src/app.ts) | 组装配置、登录方法、认证运行时、资源存储、资源模块与 `RuntimeContext`，整条链路最值得先看的文件 |
| [`src/login.ts`](src/login.ts) | 演示密码登录：`LoginMethod` 的最小实现 |
| [`panel/`](panel) | 自托管的登录面板，通过 `panelAssets` 注入 `/_auth/` |
| [`site/`](site) | 受保护的静态网页 |
| [`src/http.ts`](src/http.ts) | Node `http` 与 Web `Request`/`Response` 之间的薄适配器；部署到平台时换成对应的平台入口 |
| [`src/server.ts`](src/server.ts) | 读取 `PORT`、`VEILGATE_DEMO_PASSWORD`，启动本地服务器 |
| [`test/example.test.ts`](test/example.test.ts) | 完整登录流程测试 |

## 测试

在仓库根目录运行：

```bash
pnpm test          # 构建全部包并运行测试
pnpm test:unit     # 跳过构建，直接运行 vitest
```

本示例的测试覆盖未登录统一 404、零资源读取、面板托管、错误密码、登录与注销、Cookie 属性，以及通过 Node HTTP 适配器走一遍完整流程。

## 为什么只能本地演示

- **同源 `/_auth`**：登录面板和可复用浏览器秘密与受保护资源共用一个 origin；这里密码在服务端校验，所以同位安全模型下说得通，但不适合直接照搬到公网。
- **明文 HTTP**：为了实现 `requireHttps: false`，只监听 `127.0.0.1`。
- **公开密码**：`veilgate-demo` 写在代码里，任何人都能登录。
- **重启即清空**：会话签名密钥每次启动重新生成，页面和登录状态都在内存中，重启后旧会话全部失效。

生产环境的部署方式、拓扑选择和安全边界见仓库根目录的 [README](../../README.md)。
