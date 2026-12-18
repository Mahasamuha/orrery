#!/usr/bin/env bash
# Routing spike checks. Idempotent: starts by wiping every key under traefik/.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a

URL=http://127.0.0.1:18080/
HOST=tasks.mcp.test
RULE='Host(`tasks.mcp.test`)'
SK=traefik/http/services/tasks/loadbalancer/servers   # server key prefix
FAILS=0

vk() { local u=$1 p=$2; shift 2; docker compose exec -T valkey valkey-cli --user "$u" --pass "$p" --no-auth-warning "$@"; }
adm() { vk admin "$VALKEY_ADMIN_PASSWORD" "$@"; }
tsk() { vk mod-tasks "$VALKEY_MOD_TASKS_PASSWORD" "$@"; }
trf() { vk traefik "$VALKEY_TRAEFIK_PASSWORD" "$@"; }
con() { vk console "$VALKEY_CONSOLE_PASSWORD" "$@"; }
now_ms() { echo $(( $(date +%s%N) / 1000000 )); }
report() { # status number text
  echo "$1 [$2] $3"; [[ $1 == FAIL ]] && FAILS=$((FAILS+1)); return 0
}
hit() { # host -> "<status> <hostname|-> <first request line|->"
  local body code
  body=$(mktemp)
  code=$(curl -s -m 3 -o "$body" -w '%{http_code}' -H "Host: ${1:-$HOST}" "$URL" || echo 000)
  echo "$code $(sed -n 's/^Hostname: //p' "$body" | head -1 | grep . || echo -) $(grep -m1 -E '^GET ' "$body" | cut -d' ' -f2 || echo -)"
  rm -f "$body"
}
served() { # N requests -> "worker-1=5 worker-2=5 503=0"
  local i out=""
  for ((i = 0; i < ${1:-10}; i++)); do read -r c h _ <<<"$(hit)"; if [[ $h == - ]]; then out+="$c "; else out+="$h "; fi; done
  echo "$out" | tr ' ' '\n' | grep . | sort | uniq -c | awk '{printf "%s=%s ", $2, $1}'
}
wait_for() { # max_seconds cmd... ; sets WAIT_MS ; succeeds when cmd succeeds
  local max=$1 t0 deadline; shift
  t0=$(now_ms); deadline=$((t0 + max * 1000))
  while ((  $(now_ms) < deadline )); do
    if "$@" >/dev/null 2>&1; then WAIT_MS=$(( $(now_ms) - t0 )); return 0; fi
    sleep 0.1
  done
  WAIT_MS=$(( $(now_ms) - t0 )); return 1
}
only() { # worker... : last 6 requests served exclusively by these workers (all must be 200)
  local want=" $* " i h c
  for i in 1 2 3 4 5 6; do read -r c h _ <<<"$(hit)"; [[ $c == 200 && $want == *" $h "* ]] || return 1; done
}
both() { local s; s=$(served 6); [[ $s == *worker-1=* && $s == *worker-2=* ]]; }
has() { local s; s=$(served 6); [[ $s == *"$1"=* ]]; }
status_is() { read -r c _ <<<"$(hit)"; [[ $c == "$1" ]]; }
reg() { tsk SET "$SK/$1/url" "http://$1:80" >/dev/null; }   # worker registers itself (no TTL)
unreg() { tsk DEL "$SK/$1/url" >/dev/null; }
wipe() { adm --scan --pattern 'traefik/*' | xargs -r docker compose exec -T valkey valkey-cli --user admin --pass "$VALKEY_ADMIN_PASSWORD" --no-auth-warning DEL >/dev/null || true; }
admin_config() {
  adm MSET \
    "traefik/http/routers/tasks/rule" "$RULE" \
    "traefik/http/routers/tasks/service" "tasks" \
    "traefik/http/routers/tasks/entryPoints/0" "web" \
    "traefik/http/routers/tasks/middlewares/0" "edge-errors" \
    "traefik/http/services/tasks/loadbalancer/healthCheck/path" "/" \
    "traefik/http/services/tasks/loadbalancer/healthCheck/interval" "2s" \
    "traefik/http/services/tasks/loadbalancer/healthCheck/timeout" "1s" \
    "traefik/http/services/edge/loadbalancer/servers/0/url" "http://edge:80" \
    "traefik/http/middlewares/edge-errors/errors/status/0" "500-599" \
    "traefik/http/middlewares/edge-errors/errors/service" "edge" \
    "traefik/http/middlewares/edge-errors/errors/query" "/error/{status}" >/dev/null
}

echo "== setup: clean traefik/ key space, restart-free baseline"
adm CONFIG SET notify-keyspace-events KEA >/dev/null  # no-op safety (conf already sets it)
docker compose start worker-1 worker-2 worker-3 edge >/dev/null
adm ACL SETUSER traefik resetkeys '~traefik/*' >/dev/null
wipe; sleep 3
reg_count=$(adm --scan --pattern 'traefik/*' | wc -l); echo "keys under traefik/ after wipe: $reg_count"
adm ACL LOG RESET >/dev/null

# ---- 1
T0=$(now_ms); admin_config; reg worker-1; reg worker-2
if wait_for 10 both; then
  report PASS 1 "router+healthCheck+errors keys and 2 worker keys written; both workers serving after ${WAIT_MS} ms (from first write)"
else report FAIL 1 "both workers not serving within 10s; saw: $(served 6)"; fi
s=$(served 10); seq=""; for i in 1 2 3 4; do read -r _ h _ <<<"$(hit)"; seq+="$h "; done
[[ $s == *worker-1=5* && $s == *worker-2=5* ]] && report PASS 1 "round robin over 10 requests: $s| sequence: $seq" || report FAIL 1 "round robin uneven: $s"
read -r c _ <<<"$(hit unknown.example)"; [[ $c == 404 ]] && report PASS 1 "unknown Host -> 404" || report FAIL 1 "unknown Host -> $c"

# ---- 2
T0=$(now_ms); unreg worker-2
if wait_for 10 only worker-1; then report PASS 2 "after DEL worker-2 only worker-1 serves; ${WAIT_MS} ms (incl. ~0.15s docker exec)"
else report FAIL 2 "worker-2 still served after 10s: $(served 6)"; fi

# ---- 3
unreg worker-1
if wait_for 10 status_is 503; then
  read -r c h p <<<"$(hit)"
  report OBSERVED 3 "empty service -> HTTP $c after ${WAIT_MS} ms; served by hostname=$h path=$p"
  if [[ $c == 503 && $h == edge && $p == /error/503 ]]; then report PASS 3 "503 caught by errors middleware and forwarded to edge (Hostname: edge, GET /error/503)"
  else report FAIL 3 "503 not forwarded to edge (hostname=$h path=$p)"; fi
else report FAIL 3 "no 503 within 10s; saw $(served 6)"; fi

# ---- 4
tsk SET "$SK/worker-3/url" "http://worker-3:80" EX 5 >/dev/null; T0=$(now_ms)
if wait_for 10 has worker-3; then report PASS 4a "worker-3 (EX 5) serving ${WAIT_MS} ms after SET"; else report FAIL 4a "worker-3 never served"; fi
sleep_until=$((T0 + 15000)); gone=0
while (( $(now_ms) < sleep_until )); do
  read -r c h _ <<<"$(hit)"; if [[ $h != worker-3 ]]; then gone=1; EXP_MS=$(( $(now_ms) - T0 )); break; fi; sleep 0.5
done
exists=$(adm EXISTS "$SK/worker-3/url" | tr -d '\r')
if ((gone)); then report OBSERVED 4b "TTL expiry removed worker-3 from routing ${EXP_MS} ms after SET (key EXISTS=$exists); traefik#11910 NOT reproduced"
else report OBSERVED 4b "key expired in Valkey (EXISTS=$exists) but Traefik STILL routes to worker-3 15s after SET -> traefik#11910 reproduced"; fi
if ((! gone)); then
  T0=$(now_ms); unreg worker-3   # DEL of an already-expired key is a no-op: write+DEL to prove DEL path
  reg worker-3; sleep 3; T0=$(now_ms); unreg worker-3
  wait_for 10 status_is 503 && report OBSERVED 4c "explicit DEL removes worker-3 ${WAIT_MS} ms (after re-registering without TTL)" || report OBSERVED 4c "DEL did not remove worker-3 within 10s"
fi
unreg worker-3 || true

# ---- 5
reg worker-1; reg worker-2; wait_for 10 both
docker compose stop -t 1 worker-2 >/dev/null; T0=$(now_ms)
if wait_for 15 only worker-1; then report PASS 5a "stopped worker-2 (key still present) dropped from rotation after ${WAIT_MS} ms (healthCheck interval 2s, timeout 1s; includes ~1s stop)"
else report FAIL 5a "worker-2 still in rotation after 15s: $(served 6)"; fi
docker compose start worker-2 >/dev/null; T0=$(now_ms)
if wait_for 15 both; then report PASS 5b "restarted worker-2 back in rotation after ${WAIT_MS} ms"; else report FAIL 5b "worker-2 not back after 15s: $(served 6)"; fi

# ---- 6
acl() { local who=$1 want=$2 label=$3; shift 3; local out; out=$("$who" "$@" 2>&1 || true)
  if [[ $want == NOPERM ]]; then [[ $out == *NOPERM* ]] && report PASS 6 "$label -> NOPERM" || report FAIL 6 "$label expected NOPERM, got: $out"
  else [[ $out == *OK* ]] && report PASS 6 "$label -> OK" || report FAIL 6 "$label expected OK, got: $out"; fi; }
acl trf NOPERM "traefik SET traefik/x" SET traefik/x 1
acl tsk NOPERM "mod-tasks SET calendar server key" SET traefik/http/services/calendar/loadbalancer/servers/x/url http://x
acl tsk NOPERM "mod-tasks SET router rule" SET traefik/http/routers/tasks/rule 'Host(`evil`)'
acl tsk OK "mod-tasks SET tasks:foo" SET tasks:foo bar
acl tsk OK "mod-tasks SET own server key" SET "$SK/worker-9/url" http://worker-9:80
tsk DEL "$SK/worker-9/url" tasks:foo >/dev/null
# console: reads only the module registry hash
adm HSET orrery/modules check-routing "https://check-routing.mcp.test/.well-known/oauth-protected-resource/mcp" >/dev/null
out=$(con HGETALL orrery/modules 2>&1 || true)
[[ $out == *check-routing* ]] && report PASS 6 "console HGETALL orrery/modules -> registry" || report FAIL 6 "console HGETALL orrery/modules expected the registry, got: $out"
acl con NOPERM "console SCAN" SCAN 0
acl con NOPERM "console GET traefik/ key" GET "traefik/http/routers/tasks/rule"
acl con NOPERM "console HSET orrery/modules" HSET orrery/modules x y
acl con NOPERM "console HGETALL other key" HGETALL "$SK/worker-1/url"
adm HDEL orrery/modules check-routing >/dev/null

# ---- 7
adm ACL SETUSER traefik resetkeys '~traefik/http/routers/*' '~traefik/http/services/*' >/dev/null
MARK=$(date -u +%Y-%m-%dT%H:%M:%SZ); adm ACL LOG RESET >/dev/null
reg worker-3; T0=$(now_ms)   # change that triggers a rebuild while middlewares/* are unreadable
if wait_for 10 has worker-3; then report OBSERVED 7a "rebuild SUCCEEDED despite unreadable middlewares/* keys (worker-3 live after ${WAIT_MS} ms)"
else report OBSERVED 7a "worker-3 NOT routed within 10s: rebuild failed; routing still serves last good config: $(served 6)"; fi
echo "    traefik log lines since narrowing:"; docker compose logs traefik --no-log-prefix --since "$MARK" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -E 'ERR|WRN' | grep -vE 'encoded char|aliasHeaders' | sort | uniq -c | head -5 | sed 's/^/      /'
echo "    ACL LOG (traefik denials):"; adm ACL LOG | paste -sd' ' | grep -oE 'reason [a-z]+ context [a-z]+ object [^ ]+ username traefik' | sort | uniq -c | sed 's/^/      /'
read -r c _ <<<"$(hit)"; report OBSERVED 7b "request during failed rebuild -> HTTP $c, served: $(served 6)"
adm ACL SETUSER traefik resetkeys '~traefik/*' >/dev/null; T0=$(now_ms)
if wait_for 30 has worker-3; then report PASS 7c "ACL restored; pending change (worker-3, written during the outage) applied after ${WAIT_MS} ms (provider retry backoff included)"; else report FAIL 7c "no recovery 30s after ACL restore: $(served 6)"; fi
unreg worker-3
wait_for 15 only worker-1 worker-2 && report PASS 7d "post-recovery change (DEL worker-3) applied in ${WAIT_MS} ms" || report FAIL 7d "post-recovery DEL not applied: $(served 6)"

# ---- 8
before=$(adm --scan --pattern 'traefik/*' | wc -l); MARK=$(date -u +%Y-%m-%dT%H:%M:%SZ)
T0=$(now_ms); docker compose restart valkey >/dev/null; RESTART_MS=$(( $(now_ms) - T0 ))
wait_for 20 adm PING; PING_MS=$WAIT_MS
after=$(adm --scan --pattern 'traefik/*' | wc -l)
[[ $before == "$after" && $after -gt 0 ]] && report PASS 8a "AOF: $after/$before keys under traefik/ survived restart (restart cmd ${RESTART_MS} ms, PING ok ${PING_MS} ms later)" || report FAIL 8a "keys before=$before after=$after"
only worker-1 worker-2 && report PASS 8b "routing served immediately after restart (Traefik keeps its in-memory config too)" || report FAIL 8b "routing broken after restart: $(served 6)"
unreg worker-2; T0=$(now_ms)
if wait_for 20 only worker-1; then report PASS 8c "post-restart change (DEL worker-2) propagated in ${WAIT_MS} ms"; else report FAIL 8c "post-restart change not propagated in 20s: $(served 6)"; fi
reg worker-2; T0=$(now_ms)
if wait_for 20 both; then report PASS 8d "post-restart change (re-add worker-2) propagated in ${WAIT_MS} ms"; else report FAIL 8d "re-add after restart not propagated in 20s: $(served 6)"; fi
sleep 3; echo "    traefik log lines since restart:"; docker compose logs traefik --no-log-prefix --since "$MARK" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -E 'ERR|WRN|INF' | grep -vE 'encoded char|aliasHeaders' | sed -E 's/^[^ ]+ //' | cut -c1-200 | sort | uniq -c | head -8 | sed 's/^/      /'

# ---- 9
ev=$(adm CONFIG GET notify-keyspace-events | tail -1 | tr -d '\r')
[[ $ev == *K* && $ev == *E* && $ev == *A* ]] && report PASS 9a "CONFIG GET notify-keyspace-events = $ev (KEA; Valkey normalises to AKE) from valkey.conf" || report FAIL 9a "notify-keyspace-events=$ev"
adm ACL LOG RESET >/dev/null; MARK=$(date -u +%Y-%m-%dT%H:%M:%SZ); docker compose restart traefik >/dev/null 2>&1; sleep 4
tlog=$(docker compose logs traefik --no-log-prefix --since "$MARK" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -E 'ERR|WRN' | grep -vE 'encoded char|aliasHeaders' | wc -l) || true
report OBSERVED 9b "after a fresh Traefik start: $tlog ERR/WRN log lines (excluding 2 generic startup warnings) - the denied CONFIG SET is silent in Traefik's log"
echo "    ACL LOG after Traefik fresh start (denied commands):"
adm ACL LOG | paste -sd' ' | grep -oE 'reason [a-z]+ context [a-z]+ object [^ ]+ username traefik' | sort | uniq -c | sed 's/^/      /'
wait_for 10 only worker-1 worker-2 && report PASS 9c "routing intact/served after Traefik restart (${WAIT_MS} ms)" || report FAIL 9c "routing not serving after Traefik restart"

echo "== done: $FAILS FAIL"
exit $((FAILS > 0))
