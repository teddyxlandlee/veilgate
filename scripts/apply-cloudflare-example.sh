#!/usr/bin/env bash
#
# Apply the Veilgate Cloudflare Pages + Aliyun OSS + certificate-login scheme
# to an existing consumer workspace.
#
# This script is a workspace scaffolder: it adds Veilgate as a Git submodule
# and creates thin Pages glue files that reference the workspace packages.
# It never copies packages/* sources, never writes secrets into tracked files,
# and never deploys or creates cloud resources.

set -euo pipefail

VEILGATE_REPO_URL="https://github.com/teddyxlandlee/veilgate.git"
VEILGATE_REF="v0.1.7"
SUBMODULE_PATH="vendor/veilgate"
APP_DIR="veilgate-pages"
RUN_INSTALL=1
RUN_INIT=1

usage() {
  cat <<'EOF'
Usage: apply-cloudflare-example.sh [options]

Apply the Cloudflare Pages Functions + Aliyun OSS + certificate-login scheme to
an existing Git + pnpm project. Run from the consumer project root.

Options:
  --repo <url>       Veilgate Git repository (default: GitHub)
  --ref <ref>        Tag, branch, or commit to check out (default: v0.1.7);
                     pin to a specific tag or commit for production
  --path <dir>       Submodule path (default: vendor/veilgate)
  --app-dir <dir>    Directory for the Pages glue app (default: veilgate-pages)
  --no-install       Do not run `pnpm install`
  --no-init          Do not run `veilgate-ops init`
  -h, --help         Show this help

Existing files are never overwritten. Private keys land in
<app-dir>/.veilgate-state/ (gitignored, 0700/0600) and are never committed.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      [ "$#" -ge 2 ] || { echo "missing value for --repo" >&2; exit 2; }
      VEILGATE_REPO_URL="$2"
      shift 2
      ;;
    --ref)
      [ "$#" -ge 2 ] || { echo "missing value for --ref" >&2; exit 2; }
      VEILGATE_REF="$2"
      shift 2
      ;;
    --path)
      [ "$#" -ge 2 ] || { echo "missing value for --path" >&2; exit 2; }
      SUBMODULE_PATH="$2"
      shift 2
      ;;
    --app-dir)
      [ "$#" -ge 2 ] || { echo "missing value for --app-dir" >&2; exit 2; }
      APP_DIR="$2"
      shift 2
      ;;
    --no-install)
      RUN_INSTALL=0
      shift
      ;;
    --no-init)
      RUN_INIT=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

SUBMODULE_PATH="${SUBMODULE_PATH%/}"
APP_DIR="${APP_DIR%/}"
for dir in "$SUBMODULE_PATH" "$APP_DIR"; do
  case "$dir" in
    ""|/*|*..*)
      echo "directory options must be relative paths inside the project without '..'" >&2
      exit 2
      ;;
  esac
done
[ -n "$VEILGATE_REF" ] || { echo "--ref must not be empty" >&2; exit 2; }

command -v git >/dev/null 2>&1 || { echo "git is required" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "node is required" >&2; exit 1; }
if [ "$RUN_INSTALL" -eq 1 ]; then
  command -v pnpm >/dev/null 2>&1 || { echo "pnpm is required unless --no-install is used" >&2; exit 1; }
fi

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
  echo "run this script inside a Git project" >&2
  exit 1
}

PROJECT_ROOT="$(git rev-parse --show-toplevel)"
cd "$PROJECT_ROOT"

[ -f package.json ] || { echo "package.json not found in $PROJECT_ROOT" >&2; exit 1; }
if node -e 'const p = require("./package.json"); process.exit(p.name === "veilgate" ? 0 : 1)' 2>/dev/null; then
  echo "refusing to run inside the veilgate repository itself" >&2
  exit 1
fi

# This script is self-contained: it does not locate sibling files via
# BASH_SOURCE, so `curl ... | bash` and `bash /tmp/apply-veilgate.sh` both work.
echo "==> preparing Veilgate submodule"
SUBMODULE_CONFIG_KEY="submodule.${SUBMODULE_PATH}.url"
if [ -f .gitmodules ] && git config -f .gitmodules --get "$SUBMODULE_CONFIG_KEY" >/dev/null 2>&1; then
  echo "    submodule already configured: $SUBMODULE_PATH"
  git submodule update --init --recursive
else
  if [ -e "$SUBMODULE_PATH" ]; then
    echo "$SUBMODULE_PATH already exists but is not a configured submodule" >&2
    exit 1
  fi
  echo "    adding submodule $SUBMODULE_PATH"
  git -c protocol.file.allow=always submodule add "$VEILGATE_REPO_URL" "$SUBMODULE_PATH"
fi

echo "    checking out $VEILGATE_REF"
git -C "$SUBMODULE_PATH" fetch --tags --quiet origin
if ! git -C "$SUBMODULE_PATH" checkout --quiet "$VEILGATE_REF" 2>/dev/null; then
  if git -C "$SUBMODULE_PATH" rev-parse --verify --quiet "refs/remotes/origin/$VEILGATE_REF" >/dev/null; then
    git -C "$SUBMODULE_PATH" checkout --quiet -B "$VEILGATE_REF" "origin/$VEILGATE_REF"
  else
    git -C "$SUBMODULE_PATH" fetch --quiet origin "$VEILGATE_REF"
    git -C "$SUBMODULE_PATH" checkout --quiet FETCH_HEAD
  fi
fi
git add -- .gitmodules "$SUBMODULE_PATH"

EXAMPLE_SRC="$SUBMODULE_PATH/examples/cloudflare"
if [ ! -f "$EXAMPLE_SRC/src/gateway.ts" ] || [ ! -f "$SUBMODULE_PATH/packages/ops-cli/package.json" ]; then
  echo "the checked-out Veilgate ref does not include @veilgate/ops-cli and examples/cloudflare" >&2
  echo "switch --ref to a tag or commit that contains them" >&2
  exit 1
fi

# Create the Pages glue app; never overwrite existing files.
mkdir -p "$APP_DIR/src" "$APP_DIR/public" functions

copy_if_absent() {
  src="$1"
  dst="$2"
  if [ -e "$dst" ]; then
    echo "    skip (exists): $dst"
  else
    cp "$src" "$dst"
    echo "    created: $dst"
  fi
}

copy_if_absent "$EXAMPLE_SRC/src/gateway.ts" "$APP_DIR/src/gateway.ts"
copy_if_absent "$EXAMPLE_SRC/src/runtime.ts" "$APP_DIR/src/runtime.ts"
copy_if_absent "$EXAMPLE_SRC/.env.example" "$APP_DIR/.env.example"
copy_if_absent "$EXAMPLE_SRC/.gitignore" "$APP_DIR/.gitignore"
copy_if_absent "$EXAMPLE_SRC/public/index.html" "$APP_DIR/public/index.html"
if [ ! -e "$APP_DIR/site" ]; then
  cp -R "$EXAMPLE_SRC/site" "$APP_DIR/site"
  echo "    created: $APP_DIR/site/"
else
  echo "    skip (exists): $APP_DIR/site/"
fi

BASE_REL="$(node -e 'console.log(require("node:path").relative(process.argv[1], process.argv[2]))' "$APP_DIR" "$SUBMODULE_PATH")"
APP_NAME="$(node -e '
const fs = require("node:fs");
const name = String(JSON.parse(fs.readFileSync("package.json", "utf8")).name || "veilgate-site");
const slug = name.replace(/^@/, "").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
console.log((slug || "veilgate-site") + "-pages");
')"

HAS_EXAMPLE_RUNTIME="no"
if [ -f "$SUBMODULE_PATH/packages/example-runtime/package.json" ]; then
  HAS_EXAMPLE_RUNTIME="yes"
fi

if [ ! -e "$APP_DIR/package.json" ]; then
  node -e '
const fs = require("node:fs");
const appName = process.argv[1];
const hasExampleRuntime = process.argv[4] === "yes";
const pkg = {
  name: appName,
  version: "0.1.0",
  private: true,
  type: "module",
  scripts: {
    build: "tsc -p tsconfig.json",
    ops: "node " + process.argv[3] + "/packages/ops-cli/dist/cli.js"
  },
  dependencies: {
    "@veilgate/auth": "workspace:*",
    "@veilgate/core": "workspace:*",
    ...(hasExampleRuntime ? { "@veilgate/example-runtime": "workspace:*" } : {}),
    "@veilgate/login-cert": "workspace:*",
    "@veilgate/ops-cli": "workspace:*",
    "@veilgate/platform-cloudflare": "workspace:*",
    "@veilgate/resources-flat": "workspace:*",
    "@veilgate/storage-aliyun-oss": "workspace:*"
  }
};
fs.writeFileSync(process.argv[2], JSON.stringify(pkg, null, 2) + "\n");
' "$APP_NAME" "$APP_DIR/package.json" "$BASE_REL" "$HAS_EXAMPLE_RUNTIME"
  echo "    created: $APP_DIR/package.json"
else
  echo "    skip (exists): $APP_DIR/package.json"
fi

if [ ! -e "$APP_DIR/tsconfig.json" ]; then
  cat > "$APP_DIR/tsconfig.json" <<JSON
{
  "extends": "$BASE_REL/tsconfig.base.json",
  "compilerOptions": {
    "rootDir": "src",
    "outDir": "dist",
    "tsBuildInfoFile": "tsconfig.tsbuildinfo",
    "types": ["node"]
  },
  "include": ["src"]
}
JSON
  echo "    created: $APP_DIR/tsconfig.json"
else
  echo "    skip (exists): $APP_DIR/tsconfig.json"
fi

FN_FILE="functions/[[path]].ts"
if [ ! -e "$FN_FILE" ]; then
  cat > "$FN_FILE" <<EOF
/**
 * Cloudflare Pages Functions catch-all entry (generated by apply-cloudflare-example.sh).
 */

import { createExampleGateway } from '../$APP_DIR/dist/gateway.js';

export const onRequest = createExampleGateway();
EOF
  echo "    created: $FN_FILE"
else
  echo "    skip (exists): $FN_FILE"
fi

# Ignore operator state and Cloudflare local files at the consumer root.
GITIGNORE=".gitignore"
touch "$GITIGNORE"
for pattern in ".veilgate-state/" ".dev.vars" ".wrangler/" "oss.env"; do
  if ! grep -Fqx -- "$pattern" "$GITIGNORE"; then
    printf '%s\n' "$pattern" >> "$GITIGNORE"
    echo "    appended to $GITIGNORE: $pattern"
  fi
done

WORKSPACE_FILE="pnpm-workspace.yaml"
add_workspace_pattern() {
  pattern="$1"
  if [ ! -f "$WORKSPACE_FILE" ]; then
    printf 'packages:\n  - "%s"\n' "$pattern" > "$WORKSPACE_FILE"
    echo "    created $WORKSPACE_FILE: $pattern"
  elif ! grep -Fq -- "\"$pattern\"" "$WORKSPACE_FILE"; then
    tmp_file="$(mktemp)"
    if ! awk -v line="  - \"$pattern\"" '
      BEGIN { inserted = 0 }
      /^packages:[[:space:]]*$/ && !inserted {
        print
        print line
        inserted = 1
        next
      }
      { print }
      END { if (!inserted) exit 2 }
    ' "$WORKSPACE_FILE" > "$tmp_file"; then
      rm -f "$tmp_file"
      echo "could not find a simple 'packages:' block in $WORKSPACE_FILE" >&2
      echo "add this entry manually:" >&2
      echo "  - \"$pattern\"" >&2
      exit 1
    fi
    cat "$tmp_file" > "$WORKSPACE_FILE"
    rm -f "$tmp_file"
    echo "    added to $WORKSPACE_FILE: $pattern"
  fi
}
add_workspace_pattern "$SUBMODULE_PATH/packages/*"
add_workspace_pattern "$APP_DIR"

git add -- .gitignore "$WORKSPACE_FILE" "$FN_FILE" "$APP_DIR"

if [ "$RUN_INSTALL" -eq 1 ]; then
  MISSING_DEV="$(node -e '
const p = require("./package.json");
const installed = { ...(p.dependencies || {}), ...(p.devDependencies || {}) };
const wanted = { typescript: "typescript@^5.9.2", "@types/node": "@types/node@^24.7.0" };
console.log(Object.entries(wanted).filter(([name]) => !installed[name]).map(([, spec]) => spec).join(" "));
')"
  if [ -n "$MISSING_DEV" ]; then
    echo "==> adding workspace build devDependencies: $MISSING_DEV"
    pnpm add -D -w $MISSING_DEV
  fi
  echo "==> running pnpm install"
  pnpm install
  echo "==> building $APP_NAME and its workspace dependencies"
  pnpm --filter "$APP_NAME..." build
  OPS_CLI="$(cd "$SUBMODULE_PATH/packages/ops-cli" && pwd)/dist/cli.js"
  if [ "$RUN_INIT" -eq 1 ] && [ ! -f "$APP_DIR/.veilgate-state/ca-private.pem" ]; then
    if [ ! -f "$OPS_CLI" ]; then
      echo "ops-cli build not found at $OPS_CLI; run build then:" >&2
      echo "  (cd $APP_DIR && node \"$OPS_CLI\" init)" >&2
      exit 1
    fi
    echo "==> initialising local CA/session keys in $APP_DIR/.veilgate-state"
    (cd "$APP_DIR" && node "$OPS_CLI" init)
  fi
fi

cat <<EOF

Cloudflare Pages scheme applied.

  submodule:   $SUBMODULE_PATH ($VEILGATE_REF)
  Pages glue:  $APP_DIR/ and $FN_FILE
  app package: $APP_NAME
  state dir:   $APP_DIR/.veilgate-state/ (gitignored)

Next (config only, no code changes):
  1. Build:      pnpm --filter $APP_NAME build
  2. Certs:      pnpm --filter $APP_NAME ops -- cert issue --sub <name>
  3. OSS config: cp $APP_DIR/.env.example $APP_DIR/oss.env and fill OSS_* values
  4. Env files:  (cd $APP_DIR && pnpm --filter $APP_NAME ops -- env export \\
                    --public-host <main-host> --auth-host <auth-host> --oss-env ./oss.env)
  5. Upload:     (cd $APP_DIR && pnpm --filter $APP_NAME ops -- upload \\
                    --dir ./site --prefix site/ --oss-env ./oss.env)
  6. Deploy:     two Cloudflare Pages projects from this repo root
                 (root directory: ., build output: $APP_DIR/public, functions: functions),
                 importing auth.env into the AUTH_HOST project and main.env into
                 the PUBLIC_HOST project; bind two custom domains (*.pages.dev is blocked).

Full guide: $SUBMODULE_PATH/examples/cloudflare/README.md
EOF
