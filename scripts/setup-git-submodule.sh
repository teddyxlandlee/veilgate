#!/usr/bin/env bash
#
# Add Veilgate to an existing consumer project as a Git submodule and register
# its packages with the consumer project's pnpm workspace.
#
# Run this from a consumer project (not from the veilgate repository itself).

set -euo pipefail

VEILGATE_REPO_URL="https://github.com/teddyxlandlee/veilgate.git"
VEILGATE_REF="v0.1.4"
SUBMODULE_PATH="vendor/veilgate"
RUN_INSTALL=1

usage() {
  cat <<'EOF'
Usage: setup-git-submodule.sh [options]

Options:
  --repo <url>       Veilgate Git repository (default: GitHub)
  --ref <ref>        Tag, branch, or commit to check out (default: v0.1.4)
  --path <dir>       Submodule path, relative to the consumer project
                     (default: vendor/veilgate)
  --no-install       Do not run `pnpm install`
  -h, --help         Show this help

Run from the root of an existing Git + pnpm project. The script stages the
submodule and pnpm-workspace.yaml changes but does not commit them.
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
    --no-install)
      RUN_INSTALL=0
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
case "$SUBMODULE_PATH" in
  ""|/*|*..*)
    echo "--path must be a relative path inside the project, without '..'" >&2
    exit 2
    ;;
esac
[ -n "$VEILGATE_REF" ] || { echo "--ref must not be empty" >&2; exit 2; }

command -v git >/dev/null 2>&1 || {
  echo "git is required" >&2
  exit 1
}
command -v node >/dev/null 2>&1 || {
  echo "node is required" >&2
  exit 1
}
if [ "$RUN_INSTALL" -eq 1 ]; then
  command -v pnpm >/dev/null 2>&1 || {
    echo "pnpm is required unless --no-install is used" >&2
    exit 1
  }
fi

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
  echo "run this script inside a Git project" >&2
  exit 1
}

PROJECT_ROOT="$(git rev-parse --show-toplevel)"
cd "$PROJECT_ROOT"

[ -f package.json ] || {
  echo "package.json not found in $PROJECT_ROOT" >&2
  exit 1
}

if node -e 'const p = require("./package.json"); process.exit(p.name === "veilgate" ? 0 : 1)' 2>/dev/null; then
  echo "refusing to run inside the veilgate repository itself" >&2
  echo "run this script from the consumer project instead" >&2
  exit 1
fi

SUBMODULE_CONFIG_KEY="submodule.${SUBMODULE_PATH}.url"
if git config -f .gitmodules --get "$SUBMODULE_CONFIG_KEY" >/dev/null 2>&1; then
  echo "==> submodule already configured: $SUBMODULE_PATH"
  git submodule update --init --recursive
else
  if [ -e "$SUBMODULE_PATH" ]; then
    echo "$SUBMODULE_PATH already exists but is not a configured submodule" >&2
    exit 1
  fi
  echo "==> adding submodule $SUBMODULE_PATH"
  git -c protocol.file.allow=always submodule add "$VEILGATE_REPO_URL" "$SUBMODULE_PATH"
fi

echo "==> checking out $VEILGATE_REF"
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

WORKSPACE_FILE="pnpm-workspace.yaml"
WORKSPACE_PATTERN="$SUBMODULE_PATH/packages/*"
if [ ! -f "$WORKSPACE_FILE" ]; then
  echo "==> creating $WORKSPACE_FILE"
  cat > "$WORKSPACE_FILE" <<YAML
packages:
  - "$WORKSPACE_PATTERN"
YAML
elif ! grep -Fq -- "$WORKSPACE_PATTERN" "$WORKSPACE_FILE"; then
  echo "==> adding $WORKSPACE_PATTERN to $WORKSPACE_FILE"
  tmp_file="$(mktemp)"
  if ! awk -v line="  - \"$WORKSPACE_PATTERN\"" '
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
    echo "  - \"$WORKSPACE_PATTERN\"" >&2
    exit 1
  fi
  cat "$tmp_file" > "$WORKSPACE_FILE"
  rm -f "$tmp_file"
fi
git add -- "$WORKSPACE_FILE"

if [ "$RUN_INSTALL" -eq 1 ]; then
  echo "==> running pnpm install"
  pnpm install
fi

cat <<EOF

Veilgate submodule is ready.

  path:      $SUBMODULE_PATH
  ref:       $VEILGATE_REF
  workspace: $WORKSPACE_FILE
  staged:    .gitmodules $SUBMODULE_PATH $WORKSPACE_FILE

Next:
  - add the @veilgate/* packages you need with "workspace:*"
  - create your platform entry and adjust tsconfig.json as described in
    $SUBMODULE_PATH/docs/git-submodule.md
  - commit the staged submodule and workspace changes
EOF
