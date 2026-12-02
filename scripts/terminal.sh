#!/usr/bin/env bash
# Usage: terminal.sh KIND SESSION_ID
# Open a seat's session in its client's own interactive screen, from the folder
# the session belongs to. The room runs this in a pseudo-terminal
# (lib/terminal.ts) and shows it on the page, where the user can watch and type.
# Unlike the wake scripts nothing is passed in: what the room has to say is
# typed into the screen as if the user typed it.
set -euo pipefail

kind="${1:?缺少客户端种类}"
session="${2:?缺少 session id}"
[[ "$session" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "session id 不对：$session" >&2; exit 2; }

model=()
case "$kind" in
  claude)
    bin=/usr/local/libexec/claude-us-guard/launch
    entry=()
    if [[ -x "$bin" ]]; then
      entry=(bench)
    else
      bin="$(command -v claude || true)"
      if [[ -z "$bin" ]]; then
        bin="$(ls -d "$HOME"/.config/Claude/claude-code/*/*/claude 2>/dev/null | sort -V | tail -1 || true)"
      fi
      [[ -n "$bin" && -x "$bin" ]] || { echo "找不到 claude 可执行文件" >&2; exit 127; }
    fi
    [[ -n "${BENCH_MODEL:-}" ]] && model=(--model "$BENCH_MODEL")
    [[ -n "${BENCH_EFFORT:-}" ]] && model+=(--effort "$BENCH_EFFORT")
    case "${BENCH_SPEED:-}" in
      fast) model+=(--settings '{"fastMode":true}') ;;
      off) export CLAUDE_CODE_DISABLE_FAST_MODE=1; model+=(--settings '{"fastMode":false}') ;;
    esac
    # Where its context compacts by itself, if the user set one; beats settings files.
    [[ "${BENCH_COMPACT_WINDOW:-}" =~ ^[0-9]+$ ]] && export CLAUDE_CODE_AUTO_COMPACT_WINDOW="$BENCH_COMPACT_WINDOW"
    file="$(ls "$HOME"/.claude/projects/*/"$session".jsonl 2>/dev/null | head -1 || true)"
    if [[ -z "$file" ]]; then
      # A session the room created and never woke: start it under that id.
      [[ -n "${BENCH_NEW_DIR:-}" ]] || { echo "找不到 Claude Code 会话 $session" >&2; exit 2; }
      cd "$BENCH_NEW_DIR"
      exec "$bin" "${entry[@]}" --session-id "$session" "${model[@]}"
    fi
    dir="$(grep -m1 -o '"cwd":"[^"]*"' "$file" | head -1 | sed 's/^"cwd":"//; s/"$//' || true)"
    [[ -n "$dir" && -d "$dir" ]] && cd "$dir"
    # Its own window's permission prompts show up right here, so nothing is
    # routed to the page the way woken turns do.
    exec "$bin" "${entry[@]}" --resume "$session" "${model[@]}"
    ;;
  codex)
    here="$(cd "$(dirname "$0")" && pwd)"
    here_node="$here"
    if command -v cygpath >/dev/null 2>&1; then
      here_node="$(cygpath -m "$here")"
    fi
    node_bin="$(command -v node || true)"
    [[ -n "$node_bin" ]] || node_bin=/usr/local/nodejs/bin/node
    bin="$(command -v codex || true)"
    if [[ -z "$bin" && -x "$node_bin" ]]; then
      bin="$("$node_bin" "$here_node/codex-bin.mjs" --bundled 2>/dev/null || true)"
    fi
    if [[ -n "$bin" ]] && command -v cygpath >/dev/null 2>&1 && [[ -e "$bin" ]]; then
      bin="$(cygpath -u "$bin")"
    fi
    [[ -n "$bin" && -x "$bin" ]] || { echo "找不到 codex 可执行文件" >&2; exit 127; }
    [[ -n "${BENCH_MODEL:-}" ]] && model=(-m "$BENCH_MODEL")
    [[ -n "${BENCH_EFFORT:-}" ]] && model+=(-c "model_reasoning_effort=\"$BENCH_EFFORT\"")
    case "${BENCH_SPEED:-}" in
      fast) model+=(-c 'service_tier="priority"') ;;
      ultrafast) model+=(-c 'service_tier="ultrafast"') ;;
      off) model+=(-c 'service_tier="default"') ;;
    esac
    [[ "${BENCH_CONTEXT_WINDOW:-}" =~ ^[0-9]+$ ]] && model+=(-c "model_context_window=$BENCH_CONTEXT_WINDOW")
    [[ "${BENCH_COMPACT_WINDOW:-}" =~ ^[0-9]+$ ]] && model+=(-c "model_auto_compact_token_limit=$BENCH_COMPACT_WINDOW")
    file="$(find "$HOME/.codex/sessions" -name "rollout-*-$session.jsonl" 2>/dev/null | head -1 || true)"
    if [[ -n "$file" ]]; then
      dir="$(head -1 "$file" | grep -o '"cwd":"[^"]*"' | head -1 | sed 's/^"cwd":"//; s/"$//' || true)"
      if [[ -z "$dir" || ! -d "$dir" ]] && [[ -x "$node_bin" ]]; then
        file_node="$file"
        if command -v cygpath >/dev/null 2>&1; then
          file_node="$(cygpath -m "$file")"
        fi
        dir="$("$node_bin" -e 'try{const line=require("fs").readFileSync(process.argv[1],"utf8").split("\n")[0];console.log(JSON.parse(line)?.payload?.cwd||"")}catch{}' "$file_node" 2>/dev/null || true)"
      fi
      if command -v cygpath >/dev/null 2>&1 && [[ -n "$dir" ]]; then
        dir="$(cygpath -u "$dir" 2>/dev/null || echo "$dir")"
      fi
      [[ -n "$dir" && -d "$dir" ]] && cd "$dir"
    elif [[ -n "${BENCH_NEW_DIR:-}" ]]; then
      cd "$BENCH_NEW_DIR"
    fi
    # Codex doesn't tell its MCP server the thread id; the bench tools need it.
    # Supply command/args too so codex won't fail with invalid transport when
    # register-mcp.sh hasn't been run yet.
    node_cfg="$node_bin"
    if command -v cygpath >/dev/null 2>&1 && [[ -e "$node_cfg" ]]; then
      node_cfg="$(cygpath -m "$node_cfg")"
    fi
    MSYS_NO_PATHCONV=1 exec "$bin" resume "${model[@]}" \
      -c "mcp_servers.bench.command=\"$node_cfg\"" \
      -c "mcp_servers.bench.args=[\"$here_node/bench-mcp.mjs\",\"--agent\",\"codex\"]" \
      -c "mcp_servers.bench.tool_timeout_sec=600" \
      -c "mcp_servers.bench.env.BENCH_UUID=\"$session\"" \
      "$session"
    ;;
  *)
    echo "$kind 还不能在房间里开终端" >&2
    exit 2
    ;;
esac
