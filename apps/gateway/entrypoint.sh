#!/usr/bin/env bash
set -euo pipefail

# HOME lives on the persistent data disk (/data/omos-home), so fx's binding
# (~/.fx/omos-workspace.json) and personal Fossil instance survive restarts.
HOME_DIR="${HOME:-/data/omos-home}"
FX_DIR="$HOME_DIR/.fx"
BINDING="$FX_DIR/omos-workspace.json"
TEMPLATE="/opt/omos-workspace.json"

mkdir -p \
  "$FX_DIR" \
  "$FX_DIR/skills" \
  "$FX_DIR/thread-repos" \
  "$FX_DIR/instances" \
  "$FX_DIR/company-keys" \
  "$FX_DIR/company-promote" \
  "$HOME_DIR/.agents/skills/browseros-neo" \
  "$HOME_DIR/.agents/skills/vault-login" \
  "$HOME_DIR/.local/bin" \
  "$HOME_DIR/.local/share" \
  "${OMOS_WORKSPACE:-/data/workspace}"

# Clear Kubernetes fsGroup setgid and group-permission bits across all private
# state trees so omos never logs PrivateStatePermissionsUnsupported,
# CompanyKeyPermissionsUnsafe, or CompanyIssuerPermissionsUnsafe after pod
# restarts or fresh PVC mounts.
lock_private_state_perms() {
  for d in \
    "$FX_DIR" \
    "$FX_DIR/sessions" \
    "$FX_DIR/backups" \
    "$FX_DIR/fossil" \
    "$FX_DIR/instances" \
    "$FX_DIR/company-keys" \
    "$FX_DIR/company-promote" \
    "$FX_DIR/company-control-plane-home" \
    "$FX_DIR/company-control-plane-home/.fx"; do
    if [[ -d "$d" ]]; then
      chmod g-s "$d" 2>/dev/null || true
      chmod 0700 "$d" 2>/dev/null || true
    fi
  done
  for tree in \
    "$FX_DIR" \
    "$HOME_DIR"/actors/*/.fx; do
    if [[ -d "$tree" ]]; then
      parent_dir="$(dirname "$tree")"
      if [[ "$parent_dir" != "$HOME_DIR" ]] && [[ -d "$parent_dir" ]]; then
        chmod g-s "$parent_dir" 2>/dev/null || true
        chmod 0700 "$parent_dir" 2>/dev/null || true
      fi
      find "$tree" -type d -exec chmod g-s {} + 2>/dev/null || true
      find "$tree" -type d -exec chmod 0700 {} + 2>/dev/null || true
      find "$tree" -type f -exec chmod 0600 {} + 2>/dev/null || true
    fi
  done
  for f in \
    "$FX_DIR/settings.json" \
    "$FX_DIR/settings.lock" \
    "$FX_DIR/omos-workspace.json" \
    "$FX_DIR/credentials.json" \
    "$FX_DIR/auth.json"; do
    [ -f "$f" ] && chmod 0600 "$f" 2>/dev/null || true
  done
}
lock_private_state_perms

mkdir -p /data/tool-output /data/downloads 2>/dev/null || true

export PATH="$HOME_DIR/.local/bin:/usr/local/bin:$PATH"

# Keep /usr/local/bin/omos linked to /opt/fx and rehydrate any persisted runtime
# tooling (such as Node 24, uv/uvx, OpenHands Agent Canvas, and OpenCode) stored
# under /data/omos-home/.persisted-runtime across image rebuilds.
if [[ ! -L /usr/local/bin/omos ]] && [[ -w /usr/local/bin ]]; then
  ln -sf /opt/fx /usr/local/bin/omos || true
fi
if [[ -d "$HOME_DIR/.persisted-runtime/node24" ]] && [[ ! -e /opt/node24 ]] && [[ -w /opt ]]; then
  ln -s "$HOME_DIR/.persisted-runtime/node24" /opt/node24 || true
fi
if [[ -d "$HOME_DIR/.persisted-runtime/bin" ]]; then
  for persisted_bin in "$HOME_DIR/.persisted-runtime/bin"/*; do
    [[ -e "$persisted_bin" ]] || continue
    chmod +x "$persisted_bin" 2>/dev/null || true
    target_bin="/usr/local/bin/$(basename "$persisted_bin")"
    if [[ ! -e "$target_bin" ]] && [[ -w /usr/local/bin ]]; then
      ln -s "$persisted_bin" "$target_bin" || true
    fi
  done
fi

# Install bundled skills (browseros-neo, vault-login) into ~/.agents/skills so
# foreground prompt skill auto-binding and explicit skill calls always resolve.
if [[ -f /opt/skills/browseros-neo/SKILL.md ]]; then
  cp /opt/skills/browseros-neo/SKILL.md "$HOME_DIR/.agents/skills/browseros-neo/SKILL.md"
fi
if [[ -f /opt/skills/vault-login/SKILL.md ]]; then
  cp /opt/skills/vault-login/SKILL.md "$HOME_DIR/.agents/skills/vault-login/SKILL.md"
fi

# The gateway must bind the persistent career/campaign Fossil, not a freshly
# bootstrapped personal.fossil. fx rejects a binding whose workspace_id does
# not match the bound Fossil's identity (WorkspaceBindingMismatch), which
# exits the native host and crash-loops the gateway. Restore the correct
# binding on a fresh disk and repair a binding left pointing at personal.fossil.
mkdir -p "$HOME_DIR/.fx/instances"
CAREER_FOSSIL="/data/workspace/omos/omos.fossil"
if [[ -f "$CAREER_FOSSIL" ]] && [[ -f "$TEMPLATE" ]]; then
  NEED_BIND=0
  if [[ ! -f "$BINDING" ]]; then
    NEED_BIND=1
  else
    BIND_REPO="$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).repository||"")}catch{}' "$BINDING" 2>/dev/null || true)"
    [[ "$BIND_REPO" == "$CAREER_FOSSIL" ]] || NEED_BIND=1
  fi
  if [[ "$NEED_BIND" == "1" ]]; then
    [[ -f "$BINDING" ]] && cp "$BINDING" "$BINDING.bak-$(date +%Y%m%dT%H%M%S)" 2>/dev/null || true
    cp "$TEMPLATE" "$BINDING"
    echo "Restored gateway workspace binding to $CAREER_FOSSIL"
  fi
fi

# Materialize custom-cv-builder from the career Fossil store on first boot if
# it is not yet present on the shared workspace filesystem.
WS_DIR="${OMOS_WORKSPACE:-/data/workspace}"
if [[ -d "$WS_DIR/.git" ]]; then
  grep -qxF "omos/" "$WS_DIR/.gitignore" 2>/dev/null || echo "omos/" >> "$WS_DIR/.gitignore"
  grep -qxF ".fx/" "$WS_DIR/.gitignore" 2>/dev/null || echo ".fx/" >> "$WS_DIR/.gitignore"
fi
if [[ -f "$CAREER_FOSSIL" ]] && [[ ! -f "$WS_DIR/.fx-skills/custom-cv-builder/SKILL.md" ]]; then
  TMP_TAR="/tmp/omos-fossil-skills-$$.tar.gz"
  if /usr/local/bin/fossil tarball trunk "$TMP_TAR" --name root -R "$CAREER_FOSSIL" >/dev/null 2>&1; then
    mkdir -p "$WS_DIR/.fx-skills"
    tar -xzf "$TMP_TAR" --strip-components=2 -C "$WS_DIR/.fx-skills" root/skills/custom-cv-builder 2>/dev/null || true
  fi
  rm -f "$TMP_TAR"
fi
if [[ -d "$WS_DIR/.fx-skills/custom-cv-builder" ]] && [[ ! -e "$FX_DIR/skills/custom-cv-builder" ]]; then
  ln -s "$WS_DIR/.fx-skills/custom-cv-builder" "$FX_DIR/skills/custom-cv-builder"
fi

# Bind the Gemini provider non-interactively whenever a Gemini API key is set
# and settings.json does not already configure providers.gemini. Always enforce
# strict owner-only permissions on $FX_DIR, settings.json, and settings.lock first.
GEMINI_KEY_VALUE="${GEMINI_API_KEY:-${GOOGLE_GENERATIVE_AI_API_KEY:-}}"
HAS_GEMINI_PROVIDER="$(node -e '
const fs = require("fs");
try {
  const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(d && d.providers && d.providers.gemini ? "1" : "0");
} catch {
  process.stdout.write("0");
}
' "$FX_DIR/settings.json" 2>/dev/null || echo 0)"
if [[ -n "$GEMINI_KEY_VALUE" ]] && [[ "$HAS_GEMINI_PROVIDER" != "1" ]]; then
  lock_private_state_perms
  if GEMINI_API_KEY="$GEMINI_KEY_VALUE" /opt/fx setup gemini; then
    echo "[entrypoint] Configured Gemini provider in $FX_DIR/settings.json"
  else
    echo "[entrypoint] warn: fx setup gemini failed; check GEMINI_API_KEY and $FX_DIR permissions" >&2
  fi
fi

# Configure permission_mode=auto, MCP schema/description budgets, shared Neo
# directories (/data/tool-output and /data/downloads), and fast Gemini safety
# reviewer defaults so tool calls never get starved or silently blocked.
node -e '
const fs = require("fs");
const p = process.env.HOME + "/.fx/settings.json";
const ws = process.env.OMOS_WORKSPACE || "/data/workspace";
let d = {};
try { d = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
if (!d.permission_mode) d.permission_mode = "auto";
d.yolo_acknowledged = true;
d.max_agent_steps = 0;
d.context_limits = Object.assign({}, d.context_limits, {
  mcp_selected_schema_bytes: 4194304,
  mcp_description_bytes: 16384,
  mcp_search_result_bytes: "off",
  mcp_server_instructions_bytes: 262144,
});
if (d.providers && d.providers.gemini) {
  if (d.providers.gemini.reviewer_model === "gemini-3.8-flash") {
    d.providers.gemini.reviewer_model = "gemini-2.5-flash";
  }
  d.providers.gemini.model_metadata = Object.assign({}, d.providers.gemini.model_metadata, {
    "gemini-4-neon": {
      context_window: 1048576,
      max_output_tokens: 65536,
      supports_tool_use: true,
      supports_vision: true,
    },
  });
}
const envProvider = (process.env.OMOS_PROVIDER || "").trim();
const envModel = (process.env.OMOS_MODEL || "").trim();
const envReviewModel = (process.env.OMOS_REVIEW_MODEL || "").trim();
if (envProvider) {
  d.provider = envProvider;
}
const activeProvider = d.provider || "gemini";
d.models = Object.assign({}, d.models);
if (envModel) {
  d.models[activeProvider] = envModel;
}
if (envReviewModel) {
  d.review_model = envReviewModel;
}
d.workspaces = Object.assign({}, d.workspaces);
const wsCfg = Object.assign({}, d.workspaces[ws]);
if (wsCfg.review_model === "gemini-3.8-flash") {
  wsCfg.review_model = "gemini-2.5-flash";
}
const extraDirs = Array.isArray(wsCfg.additional_directories) ? wsCfg.additional_directories.slice() : [];
for (const dir of ["/data/tool-output", "/data/downloads"]) {
  if (fs.existsSync(dir) && !extraDirs.includes(dir)) extraDirs.push(dir);
}
wsCfg.additional_directories = extraDirs;
d.workspaces[ws] = wsCfg;
fs.writeFileSync(p, JSON.stringify(d), { mode: 0o600 });
' || echo "Warning: could not update settings.json defaults"

lock_private_state_perms

# Install the browseros-neo MCP config on first boot. The neo MCP endpoint
# rejects the default "neo:9010" Host header, so a tiny local proxy rewrites
# Host to "localhost:9010" and fx connects to it on loopback.
MCP_CONFIG="$FX_DIR/mcp.json"
# Keep the enforced browseros-neo config in sync with the image. A stale config
# left on an existing data disk must not shadow the baked version.
if node -e 'const f=require("fs");process.exit(f.existsSync(process.argv[1])&&f.readFileSync(process.argv[1],"utf8")===f.readFileSync(process.argv[2],"utf8")?0:1)' "$MCP_CONFIG" /opt/mcp.json 2>/dev/null; then
  : # already current
else
  [[ -f "$MCP_CONFIG" ]] && cp "$MCP_CONFIG" "$MCP_CONFIG.bak-$(date +%Y%m%dT%H%M%S)" 2>/dev/null || true
  cp /opt/mcp.json "$MCP_CONFIG"
  echo "Installed browseros-neo MCP config in $MCP_CONFIG"
fi

node /usr/local/bin/neo-mcp-proxy.mjs >/tmp/neo-mcp-proxy.log 2>&1 &
for _ in $(seq 1 50); do
  if node -e 'const net=require("node:net");const s=net.connect(9010,"127.0.0.1",()=>{s.end();process.exit(0);});s.on("error",()=>process.exit(1));' 2>/dev/null; then
    break
  fi
  sleep 0.1
done

# Bring OpenHands Agent Canvas back up automatically if configured on disk.
if [[ "${OMOS_DISABLE_AGENT_CANVAS:-0}" != "1" ]] && [[ -x /usr/local/bin/agent-canvas ]] && [[ -d "$HOME_DIR/.openhands/agent-canvas" ]]; then
  /usr/local/bin/agent-canvas >/tmp/agent-canvas.log 2>&1 &
fi

exec node /opt/gateway/bin/start.mjs \
  --workspace "${OMOS_WORKSPACE:-/data/workspace}" \
  --binary /opt/fx \
  --host 0.0.0.0 \
  --port "${OMOS_GATEWAY_PORT:-3220}"
