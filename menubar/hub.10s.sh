#!/bin/bash
# <swiftbar.hideRunInTerminal>true</swiftbar.hideRunInTerminal>
# <swiftbar.hideLastUpdated>true</swiftbar.hideLastUpdated>
# <swiftbar.hideDisablePlugin>true</swiftbar.hideDisablePlugin>
# <swiftbar.hideSwiftBar>true</swiftbar.hideSwiftBar>
# Hub menu-bar item. Symlinked into the SwiftBar plugin folder.
JQ=/opt/homebrew/bin/jq
REPO_DIR="$(cd "$(dirname "$(readlink "$0" || echo "$0")")/.." && pwd)"
PORT_ENV="$(grep -E '^PORT=' "$REPO_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2-)"
HUB="http://127.0.0.1:${HUB_PORT:-${PORT_ENV:-7777}}"   # same port as the hub (PORT in .env)
PRESET_CMD="$(cd "$(dirname "$(readlink "$0" || echo "$0")")/.." && pwd)/bin/preset"


s=$(curl -s -m 2 "$HUB/status")
presets=$(curl -s -m 2 "$HUB/presets")
icon() { echo "$presets" | $JQ -r --arg p "$1" '.[$p].icon // "⚪️"'; }
if [[ -z "$s" ]]; then
  echo "⚠️ Hub off | color=#ff6b6b"
  echo "---"
  echo "Hub isn't running on $HUB"
  exit 0
fi

preset=$(echo "$s" | $JQ -r '.preset // empty')
label=$(echo "$s" | $JQ -r '.label // "—"')
pending=$(echo "$s" | $JQ -r '.pending // empty')
nfail=$(echo "$s" | $JQ '[.results[]? | select(.ok == false)] | length')
unseen=$(echo "$s" | $JQ -r '.inboxUnseen // 0')
# Kept short: on notched MacBooks an item that reaches the notch is hidden by macOS.
shown="$unseen"; [[ "$unseen" -gt 99 ]] && shown="99+"
badge=""; [[ "$unseen" -gt 0 ]] && badge=" $shown"
disk=$(echo "$s" | $JQ -r '.diskFreeGB // empty')
lowdisk=""; [[ -n "$disk" ]] && awk "BEGIN{exit !($disk < 2)}" && lowdisk=1
[[ -n "$lowdisk" ]] && badge="$badge 💾"

if [[ -n "$pending" ]]; then
  echo "⏳"
elif [[ "$nfail" -gt 0 ]]; then
  echo "$(icon "$preset")$badge ⚠️ | color=#ffb347"
else
  echo "$(icon "$preset")$badge"
fi

echo "---"
echo "$(icon "$preset") $label${pending:+ (switching to $pending…)}"
[[ -n "$lowdisk" ]] && echo "💾 Disk low: ${disk} GB free (WhatsApp and the inbox need space) | color=#ff6b6b"
echo "$s" | $JQ -r 'select(.autoEnd) | "⏱ Until " + (.autoEnd.at | sub("\\.[0-9]+Z$";"Z") | fromdate | strflocaltime("%-I:%M %p")) + ", then " + .autoEnd.then + " | size=12 color=#4fc3f7"'
echo "$s" | $JQ -r 'select(.at) | "Set at " + (.at | sub("\\.[0-9]+Z$";"Z") | fromdate | strflocaltime("%-I:%M %p")) + " | size=12 color=#888888"'
echo "$s" | $JQ -r '
  def t: (. / 1000 | strflocaltime("%-I:%M %p"));
  def cap: (.[0:1] | ascii_upcase) + .[1:];
  (select(.calendar.auto) | "📅 From calendar until \(.calendar.current.end | t), then back to \(.calendar.returnTo // "in" | cap) | size=12 color=#4fc3f7"),
  (select(.calendar.next) | "📅 Next meeting \(.calendar.next.start | t)  (\(.calendar.next.source | cap)) | size=12 color=#888888"),
  (.calendar.sources[]? | select(.ok | not) | "📅 \(.name | cap) calendar: \(.error // "not reachable") | size=12 color=#ff6b6b")'
echo "$s" | $JQ -r '.results[]? | (if .ok == null then "⏳ " elif .ok then "✅ " else "❌ " end) + (.target|sub("slack:";"Slack · ")|sub("^whatsapp$";"WhatsApp")) + (if .ok == null then "  updating…" elif .ok then "  (\(.ms) ms)" else "  — \(.error)" end) + " | size=12"'
wa=$(echo "$s" | $JQ -r '.whatsapp.state // empty')
case "$wa" in
  qr) echo "📱 WhatsApp: scan QR to link | href=$HUB/whatsapp terminal=false color=#ffb347";;
  ready|off|syncing|"") ;;
  *) echo "📱 WhatsApp: $wa — $(echo "$s" | $JQ -r '.whatsapp.detail') | size=12 color=#ff6b6b";;
esac
if [[ "$unseen" -gt 0 ]]; then echo "📥 Inbox — $unseen new | href=$HUB/inbox"; else echo "📥 Inbox | href=$HUB/inbox"; fi
echo "---"
echo "$presets" | $JQ -r 'to_entries | sort_by(.value.key // 99)[] | [.key, (.value.icon // "⚪️"), .value.label, (.value.key // "" | tostring)] | @tsv' |
while IFS=$'\t' read -r p ic name k; do
  mark=""; [[ "$p" == "$preset" ]] && mark=" ✓"
  echo "$ic $name$mark   ${k:+⌃⌥$k} | bash=\"$PRESET_CMD\" param1=$p terminal=false"
done
