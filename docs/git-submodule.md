# 不发布 npm：以 Git submodule + pnpm workspace 接入 Veilgate

本文说明如何把 Veilgate 作为 **Git submodule** 引入一个独立项目，并在消费项目的
pnpm workspace 中直接使用 `@veilgate/*` 子包。这个方式不需要把任何包发布到 npm。

适用场景：

- Veilgate 只作为一个 GitHub 仓库维护，不发布 npm 包；
- 消费项目使用 pnpm；
- 希望把 Veilgate 固定到某个 tag 或 commit，并随消费项目一起构建、部署；
- 希望继续使用各子包里现有的 `workspace:*` 依赖关系。

> 本文以消费项目根目录直接是站点为例。如果你的站点在 `apps/site` 之类的子目录，
> 把下文根目录相关的路径替换成对应目录即可。

## 快速设置

在已经初始化的消费项目根目录执行：

```bash
curl -fsSL https://raw.githubusercontent.com/teddyxlandlee/veilgate/v0.1.0/scripts/setup-git-submodule.sh -o /tmp/setup-veilgate.sh
bash /tmp/setup-veilgate.sh
```

脚本会添加 submodule、检出指定 tag/commit、把 `vendor/veilgate/packages/*`
加入 `pnpm-workspace.yaml`，并执行 `pnpm install`。它只暂存改动，不会自动 commit。

也可以直接运行仓库里的脚本：

```bash
bash /path/to/veilgate/scripts/setup-git-submodule.sh --ref v0.1.0
```

可用参数：

```text
--repo <url>        Veilgate Git 仓库地址（默认 GitHub）
--ref <ref>         tag、分支或 commit（默认 v0.1.0）
--path <dir>        submodule 路径（默认 vendor/veilgate）
--no-install        不执行 pnpm install
```

如果不想使用脚本，按下面的手动步骤操作即可。

## 目录结构

接入后，消费项目大致如下：

```text
my-site/
├── pnpm-workspace.yaml
├── package.json
├── tsconfig.json
├── netlify.toml
├── netlify/edge-functions/gateway.ts
├── src/
├── public/
└── vendor/
    └── veilgate/              # git submodule，固定到一个 commit
        ├── packages/
        │   ├── core/
        │   ├── auth/
        │   ├── login-cert/
        │   ├── resources-flat/
        │   ├── platform-netlify/
        │   └── platform-cloudflare/
        ├── scripts/
        └── tsconfig.base.json
```

`vendor/veilgate/packages/*` 会成为消费项目 workspace 的成员；它们内部的
`workspace:*` 由消费项目的 workspace 解析。

## 1. 在消费项目中固定 Veilgate 版本

先把 Veilgate 仓库推到 GitHub，并打上 tag，例如：

```bash
cd /path/to/veilgate
git tag v0.1.0
git push origin v0.1.0
```

然后在消费项目根目录添加 submodule：

```bash
cd /path/to/my-site
git submodule add https://github.com/teddyxlandlee/veilgate.git vendor/veilgate
cd vendor/veilgate
git checkout v0.1.0
cd ../..
git add .gitmodules vendor/veilgate
git commit -m "Pin veilgate v0.1.0"
```

submodule 实际记录的是 **commit hash**，tag 只是选择 commit 的方便方式。需要固定到
更确定的版本时，直接 checkout commit hash 即可：

```bash
cd vendor/veilgate
git checkout <commit-sha>
cd ../..
git add vendor/veilgate
git commit -m "Pin veilgate to <commit-sha>"
```

其他开发者首次克隆消费项目时，需要初始化 submodule：

```bash
git clone --recurse-submodules https://github.com/<you>/my-site.git
# 已经普通 clone 的情况：
git submodule update --init --recursive
```

## 2. 把 Veilgate 子包纳入消费项目的 pnpm workspace

在消费项目根目录创建或修改 `pnpm-workspace.yaml`：

```yaml
packages:
  - "vendor/veilgate/packages/*"
```

消费项目的根 package 本身会自动属于 workspace，不需要额外把 `"."` 写进去。

如果消费项目本来就有自己的 workspace 配置，只需追加这一项：

```yaml
packages:
  - "apps/*"
  - "vendor/veilgate/packages/*"
```

然后执行：

```bash
pnpm install
```

此时消费项目里的 `workspace:*` 会指向 `vendor/veilgate/packages/*` 中的本地子包。
Veilgate 各子包内部的 `@veilgate/core: workspace:*` 也会被同一个 workspace 解析。

## 3. 消费项目的 dependencies

如果消费项目根 package 就是站点，它的 `package.json` 可以继续使用 workspace 协议：

```json
{
  "name": "my-site",
  "private": true,
  "type": "module",
  "dependencies": {
    "@netlify/blobs": "^10.7.9",
    "@veilgate/auth": "workspace:*",
    "@veilgate/core": "workspace:*",
    "@veilgate/login-cert": "workspace:*",
    "@veilgate/platform-netlify": "workspace:*",
    "@veilgate/resources-flat": "workspace:*"
  },
  "devDependencies": {
    "@types/node": "^24.7.0",
    "typescript": "^5.9.2"
  }
}
```

这几项都是直接依赖，因为站点源码会直接 import 它们：

- `@veilgate/core`：存储、配置、`RuntimeContext` 等；
- `@veilgate/auth`：认证运行时和会话桥；
- `@veilgate/login-cert`：证书登录；
- `@veilgate/platform-netlify`：Netlify Edge Function 入口；
- `@veilgate/resources-flat`：受保护资源模块；
- `@netlify/blobs`：示例中的 Netlify Blobs 存储适配器。

不使用某一部分时可以删除对应依赖。例如不用证书登录就去掉 `@veilgate/login-cert`，
不用示例中的 Blobs 适配器就去掉 `@netlify/blobs`。

`typescript` 和 `@types/node` 是消费项目自己的构建依赖。Veilgate 子包不声明它们，
因为 Veilgate 仓库原本依赖根目录的 devDependencies；把子包放进消费项目 workspace 后，
需要由消费项目提供这些构建工具。

## 4. 构建

构建时让 pnpm 连同 workspace 依赖一起构建：

```bash
pnpm --filter my-site... build
```

过滤器末尾的 `...` 表示“该包及其 workspace 依赖”，所以会先构建
`@veilgate/core`、`@veilgate/auth` 等被站点依赖的包，再构建站点自身。

如果站点包名不是 `my-site`，替换成实际的包名。不要直接只执行 `pnpm build`，除非
消费项目的 `build` 脚本本身已经包含依赖构建步骤。

构建产物会出现在 `vendor/veilgate/packages/*/dist/` 中。Veilgate 的 `.gitignore`
已经忽略这些目录，因此不会污染 submodule。

## 5. Netlify 配置

站点入口可以继续沿用 [`examples/netlify`](../examples/netlify) 的写法，但需要把
原来相对于 Veilgate monorepo 根目录的路径改成消费项目自己的路径：

```toml
[build]
  command = "pnpm --filter my-site... build"
  publish = "public"
  edge_functions = "netlify/edge-functions"

[build.environment]
  NODE_VERSION = "22"

[[edge_functions]]
  function = "gateway"
  path = "/*"
```

如果从 [`examples/netlify`](../examples/netlify) 复制模板：

1. 把 `examples/netlify` 的内容放到消费项目根目录，或按自己的目录结构调整；
2. 修改 `package.json` 的包名（例如 `my-site`）；
3. 在 `dependencies` 中保留 `workspace:*`，并加入站点需要的 Veilgate 包；
4. 补上 `typescript`、`@types/node` 等 devDependencies；
5. 修改 `netlify.toml` 中的 filter、`publish` 和 `edge_functions` 路径；
6. 修改 `tsconfig.json` 的继承路径。原模板是：
   ```json
   "extends": "../../tsconfig.base.json"
   ```
   放到消费项目根目录后可改为：
   ```json
   "extends": "./vendor/veilgate/tsconfig.base.json"
   ```
   或者直接把需要的编译选项复制到消费项目的 `tsconfig.json` 中。

Netlify 支持在构建时拉取 submodule。submodule 仓库是私有时，需要给 Netlify 的
GitHub 集成相应的仓库访问权限，否则克隆会失败。

## 6. 更新 Veilgate

更新消费项目中的 Veilgate 时，在 submodule 中切换到目标 tag 或 commit，然后提交
submodule 指针：

```bash
cd vendor/veilgate
git fetch --tags
git checkout v0.2.0
cd ../..
git add vendor/veilgate
git commit -m "Bump veilgate to v0.2.0"
pnpm install
```

`pnpm install` 用于刷新消费项目的 lockfile，使新的 workspace 版本和依赖关系进入
锁文件。提交后，其他开发者和 CI 会通过 submodule 指针得到同一个 Veilgate commit。

## 为什么不用 Git URL 直接依赖子包

pnpm 支持以下 Git 子目录写法：

```json
{
  "@veilgate/core": "github:teddyxlandlee/veilgate#v0.1.0&path:/packages/core"
}
```

但直接这样使用当前 Veilgate 子包会遇到两个问题：

1. 子包内部仍有 `"@veilgate/core": "workspace:*"` 这类依赖。Git 依赖不会自动把
   同一个 Git 仓库里的其他子包加载成 workspace 成员，pnpm 会报无法解析 workspace
   依赖。测试结果类似：
   ```text
   Cannot resolve package from workspace because workspace packages were not loaded into the resolver
   Failed to resolve @veilgate/core@workspace:*
   ```
2. `packages/*/dist/` 默认不提交到 Git。子包的 `main`/`types` 指向 `dist`，直接拉取
   Git 子目录时没有构建产物；而构建又依赖 Veilgate monorepo 根部的脚本和 devDependencies。

因此，**当前仓库推荐使用 submodule + pnpm workspace**，而不是把每个子包单独写成
Git URL 依赖。这样不需要修改 Veilgate 的源码，也不需要把 `dist` 提交到 Git。

## 注意事项

- 不要删除 Veilgate 子包中的 `workspace:*`；在这个方案里它们正是由消费项目的
  workspace 解析的。
- 不要把 `vendor/veilgate` 当作独立项目运行 `pnpm install` 后就直接在消费项目里引用；
  统一在消费项目根目录执行 `pnpm install`。
- 如果消费项目使用 npm 或 yarn，而不是 pnpm，`workspace:*` 不能原样使用；本方案以
  pnpm 为前提。
- submodule 固定的是 commit，不是分支。升级时必须显式切换 commit 并提交消费项目的
  submodule 指针，不能只改 `.gitmodules` 里的 URL。
- 如果 submodule 仓库是私有的，除了本地凭据外，还要给 Netlify（或其他 CI）配置访问权限。

## 参考

- [pnpm Workspace](https://pnpm.io/workspaces)
- [pnpm Supported package sources](https://pnpm.io/package-sources)
- [Netlify Git workflows](https://docs.netlify.com/build/git-workflows/overview/)
