#!/data/data/com.termux/files/usr/bin/bash
# restart-host.sh - sanctioned DSH restart: hold the watchdog, retire the current
# stack slot, let supervise.mjs bring a fresh stack (and host) up, release, and
# queue one continuation prompt so the interrupted turn resumes by itself.
#
# Why the indirection: `ps | grep stack.mjs` also matches supervise.mjs, because
# the supervisor's argv embeds the child command. Killing that hit the watchdog
# and left an orphaned host holding the slot port (2026-11-28). The stack is
# therefore resolved as the supervisor's child, never by substring alone.
#
# The continuation flag is consumed by the companion plugin on host start
# (integrations/companion/host.mjs, scheduleStartupNudge). It is skipped by
# design while autonomy is enabled and unpaused, since autonomy wakes itself.
#
#   restart-host.sh                 restart with the default continuation text
#   restart-host.sh "text"          restart with a custom continuation text
#   restart-host.sh --dry-run [text] report the targets, change nothing
set -u
STATE="$HOME/.local/state/sliver-wolf-stack"; HOLD="$STATE/hold"; LOG="$STATE/manual-restart.log"
NUDGE="$HOME/.local/state/sliver-wolf-m9/nudge-on-start"
DEFAULT_NOTE='【自动继续】宿主已重启：先检查当前进度（git status、最近提交、待办），再继续被中断的工作；每步验证后提交并推送 agent/dev。'
DRY=0; NOTE=""
for a in "$@"; do case "$a" in --dry-run) DRY=1 ;; *) NOTE="$a" ;; esac; done
mkdir -p "$STATE" "$(dirname "$NUDGE")"
[ "$DRY" = 0 ] && exec >>"$LOG" 2>&1

psx() { adb shell "ps -A -o PID,PPID,ARGS 2>/dev/null" 2>/dev/null; }
say() { echo "$@"; }

say "=== $(date -Is) restart requested by $$ (dry-run=$DRY) ==="
sup=$(psx | grep 'supervise\.mjs' | grep -v grep | awk '{print $1}' | head -1)
stack=$(psx | awk -v s="${sup:-0}" '$2==s && /stack\.mjs/ {print $1}' | head -1)
# The DSH host is intentionally detached (PPID 1), so "PPID 1" alone does not
# mean orphan. Remember today's host, and only retire it if it outlives the
# stack restart — that is the stale-orphan case that blocks the slot port.
hosts=$(psx | grep 'dsh/lib/bin' | grep -v grep | awk '{print $1}')
say "supervisor=${sup:-none} stack=${stack:-none} host=${hosts:-none}"

if [ "$DRY" = 1 ]; then say "dry-run: would write nudge flag and restart; nothing changed"; exit 0; fi
if [ -z "${sup:-}" ]; then say "no supervisor; refusing to touch processes"; exit 1; fi

printf '%s\n' "${NOTE:-$DEFAULT_NOTE}" > "$NUDGE" && say "nudge flag written"
echo $$ > "$HOLD"
# Retire the host FIRST. It is detached and owns the slot port, so if it is still
# alive when the new stack starts the bind fails, the health probe marks the stack
# dead and the watchdog burns extra restarts (observed 2026-11-28: 4 instead of 1).
for h in $hosts; do say "retiring host $h"; kill -TERM "$h" 2>&1 || true; done
[ -n "${hosts:-}" ] && sleep 4
[ -n "${stack:-}" ] && { say "retiring stack $stack"; kill -TERM "$stack" 2>&1 || say "stack kill failed"; }
for i in $(seq 1 60); do
  sleep 2
  now=$(psx | awk -v s="$sup" '$2==s && /stack\.mjs/ {print $1}' | head -1)
  if [ -n "${now:-}" ] && [ "$now" != "${stack:-}" ]; then
    sleep 6; rm -f "$HOLD"
    say "stack restarted as $now after $((i*2))s; hold released"
    exit 0
  fi
done
rm -f "$HOLD"; say "timeout waiting for a new stack"; exit 1
