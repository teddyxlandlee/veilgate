# @veilgate/ops-cli

Veilgate 的运维命令行工具，提供证书管理、部署配置生成与 Aliyun OSS 数据上传。它是 Node-only 的独立工具包，**不被任何运行时包或平台入口依赖**；CA 私钥与会话签名私钥不会进入部署产物。生成的环境变量文件适用于所有平台示例（Cloudflare Pages、Netlify Edge Functions 等）。

## 安装与运行

在 pnpm workspace 中构建后，可以用 `veilgate-ops`（bin）或 `pnpm --filter @veilgate/ops-cli exec veilgate-ops` 调用。

## 状态目录与私钥边界

- 默认状态目录是当前工作目录下的 `.veilgate-state/`，目录 `0700`、私钥文件 `0600`。
- 只有显式传入 `--state-dir <DIR>` 且目标位于工作区之外时，才需要再加 `--allow-external-state` 确认；工具不会隐式读取或写入 `$HOME`。
- 已存在的私钥永不覆盖、不打印私钥内容；已有公钥却缺少私钥时会拒绝重新签发，避免静默替换 CA。
- `ca-private.pem`、`session-private.pem`、`users/*.private.pem` 与 `env/*.env` 都应留在本地并加入 `.gitignore`，绝不提交或上传。

## 命令

| 命令 | 作用 |
| --- | --- |
| `init` | 创建/复用 CA 密钥对、会话签名密钥对与 `AUTH_BRIDGE_CREDENTIAL`，写入 CA 公钥指纹 |
| `cert issue --sub NAME [--days N] [--out DIR]` | 生成用户 Ed25519 密钥对并由 CA 签发 `VEILGATE-CERT` 证书，记录 jti |
| `cert list` | 列出已签发证书与吊销/过期状态 |
| `cert revoke <jti...>` | 更新本地 `revoked.json` |
| `cert publish-revoked` | 将 `_auth/revoked.json` 上传到 OSS 的认证命名空间使其生效 |
| `cert verify <file>` | 用本地 CA 公钥验证证书签名与有效期 |
| `env export [--public-host HOST --auth-host HOST] [--oss-env FILE]` | 生成 `auth.env` 与 `main.env`，按职责隔离签名私钥与验签公钥 |
| `upload --dir DIR [--prefix site/] [--dry-run] [--delete]` | 遍历本地目录并上传到 OSS 资源命名空间（会做键空间校验） |

OSS 变量 (`OSS_REGION`、`OSS_BUCKET`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`、可选 `OSS_SECURITY_TOKEN`/`OSS_ENDPOINT`) 从进程环境变量或 `--oss-env FILE` 读取。`--oss-env` 只是通用的 env 文件，`PUBLIC_HOST`、`AUTH_HOST` 与可选 `SITE_KEY_PREFIX`/`SITE_CACHE_POLICY`/`SITE_ETAG` 也可以放在同一文件中，省略对应命令行参数时会自动读取；显式传入的命令行参数优先。

`env export` 生成的两个文件中：

- `auth.env` 含 `SESSION_SIGNING_KEY`、`VEILGATE_CA_PUBLIC_KEY`、`VEILGATE_EXPECTED_ISSUER`、`AUTH_BRIDGE_CREDENTIAL`；
- `main.env` 含 `SESSION_VERIFY_KEYS`、`AUTH_BRIDGE_CREDENTIAL`、`SITE_*`；
- 两者都不含 CA 私钥或用户私钥；未在环境中提供的 OSS 变量以注释占位符输出，下游只需补配置、无需改代码。
