#!/usr/bin/env bash
# Rehearses the development copy (infra/devcopy) on the running stack of stack-sim.sh (run `vm-sim.sh up`, `vm-sim.sh provision` and
# `stack-sim.sh up` first): installs it next to production exactly as on the VM, checks it from a client on the "internet", and removes it.
#
#   infra/verify/local/devcopy-sim.sh [all|install|check|remove]      (default: all)
#
# Images localhost/ebooktrivia/{public,admin,worker}:dev must exist in Docker (infra/images/app/Containerfile; admin with
# ADMIN_ORIGIN=https://admin.dev.example.test); they are copied into the sim's podman, so `devcopy.sh build` itself is not rehearsed.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/verify/local/lib.sh
. "$HERE/lib.sh"
NAME=${VM_SIM_NAME:-ebt-vm-sim}
CLIENT=ebt-sim-client
SIM_IP=192.0.2.10
PASSWORD='rehearsal password 1'
LP=00000000-0000-4000-8000-00000000a001

sim() { docker exec -e EBT_PROVISION_SIM=1 "$NAME" "$@"; }
sim_in() { docker exec -i -e EBT_PROVISION_SIM=1 "$NAME" "$@"; }
app() { sim /opt/ebooktrivia/infra/provision/as-app.sh "$@"; }
sql() { sim_in /opt/ebooktrivia/infra/provision/as-app.sh podman exec -i -u postgres "$1" psql -X -q -At -v ON_ERROR_STOP=1 -d ebooktrivia; }
FAILURES=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() {
  FAILURES=$((FAILURES + 1))
  printf 'FAIL  %s\n' "$*"
}
expect() { if [[ $3 == "$2" ]]; then pass "$1: $3"; else fail "$1: want '$2', got '${3:-<none>}'"; fi; }
curl_client() {
  local args=() host
  for host in admin play order api landing; do args+=(--resolve "$host.dev.example.test:443:$SIM_IP" --resolve "$host.example.test:443:$SIM_IP"); done
  docker exec "$CLIENT" curl -sk -m 20 "${args[@]}" "$@"
}
code() { curl_client -o /dev/null -w '%{http_code}' "$@"; }
# Production's rows, every table, as one digest: the development copy must never change it. Heartbeats and rollups move on their own.
production_digest() {
  sql postgres <<'SQL'
SELECT string_agg(d, ',' ORDER BY d) FROM (
  SELECT t.tablename || ':' || (xpath('/row/h/text()', query_to_xml(format('SELECT count(*) || md5(coalesce(string_agg(x::text, %L ORDER BY x::text), %L)) AS h FROM %I.%I x', '|', '', t.schemaname, t.tablename), false, true, '')))[1]::text AS d
    FROM pg_tables t WHERE t.schemaname IN ('public', 'player_auth', 'admin_auth') AND t.tablename NOT IN ('heartbeats', 'report_rollup_state', 'outbox', 'alerts')) x;
SQL
}

install() {
  local image
  for image in public admin worker; do docker save "localhost/ebooktrivia/$image:dev" | sim_in /opt/ebooktrivia/infra/provision/as-app.sh podman load -q; done
  sim_in bash -c 'umask 077 && cat > /etc/ebooktrivia/devcopy.env' <<<'DEV_DOMAIN=dev.example.test'
  # A live page as the console publishes it: with production's SDK tag.
  # shellcheck disable=SC2016 # expanded inside the sim
  sim runuser -u ebt -- bash -c 'printf "<!doctype html><html><head><title>LP</title><script src=\"https://api.example.test/sdk/v1.js\" data-lp=\"lp_vmsim0001\" async></script></head><body>release one</body></html>" > /srv/lp/versions/$0/1/index.html' "$LP"
  sql postgres <<'SQL'
INSERT INTO players (id, phone, name) VALUES ('00000000-0000-4000-8000-00000000d001', '+6281298765432', 'Siti Rahmawati') ON CONFLICT DO NOTHING;
INSERT INTO player_programs (player_id, program_id, first_paid_at, eligible) SELECT '00000000-0000-4000-8000-00000000d001', id, now(), true FROM programs WHERE slug = 'vm-sim' ON CONFLICT DO NOTHING;
SQL
  BEFORE=$(production_digest)
  restarts_before=$(started postgres valkey public-a public-b admin worker internal)
  # The page answers through the whole installation; one request a second, counted.
  docker exec -d "$CLIENT" sh -c 'rm -f /tmp/hits; for i in $(seq 1 240); do curl -sk -m 12 -o /dev/null -w "%{http_code}\n" --resolve play.example.test:443:192.0.2.10 https://play.example.test/login >> /tmp/hits; sleep 1; done'
  sim /opt/ebooktrivia/infra/devcopy/devcopy.sh install
  printf '\n### a second run changes nothing and leaves Caddy alone\n'
  local second
  second=$(sim /opt/ebooktrivia/infra/devcopy/devcopy.sh install)
  if grep -q 'caddy unchanged' <<<"$second"; then pass "second install does not restart Caddy"; else fail "second install restarted Caddy"; fi
  expect "production's containers were not restarted" "$restarts_before" "$(started postgres valkey public-a public-b admin worker internal)"
  expect "production's data is unchanged by the installation" "$BEFORE" "$(production_digest)"
  local bad
  bad=$(docker exec "$CLIENT" sh -c 'grep -vc "^200$" /tmp/hits || true; wc -l < /tmp/hits' | xargs)
  printf 'production while installing: "<not 200> <requests>" = %s\n' "$bad"
  # Caddy's own restart takes about a second, in which it may refuse a TLS handshake: at one request a second that is one, two at the edge.
  if ((${bad%% *} <= 2)); then pass "production answered during the installation, but for Caddy's restart"; else fail "production missed requests during the installation: $bad"; fi
}
started() {
  local c
  for c in "$@"; do printf '%s ' "$(app podman inspect --format '{{.State.StartedAt}}' "$c" | tr -d '\r\n')"; done
}

check() {
  printf '\n### closed without the password\n'
  local host
  for host in play order landing; do
    expect "https://$host.dev.example.test/ sends a stranger to the password page" 302 "$(code "https://$host.dev.example.test/")"
  done
  expect "the landing page's own address is remembered" "https://play.dev.example.test/api/v1/dev/gate?to=https%3A%2F%2Flanding.dev.example.test%2F%3Fcid%3DA1" \
    "$(curl_client -o /dev/null -w '%{redirect_url}' 'https://landing.dev.example.test/?cid=A1')"
  expect "the password page itself opens" 200 "$(code https://play.dev.example.test/api/v1/dev/gate)"
  expect "it is not on the api host" 404 "$(code https://api.dev.example.test/api/v1/dev/gate)"
  expect "it does not exist in production" 404 "$(code https://play.example.test/api/v1/dev/gate)"
  expect "nobody gets in while no password is set" 503 "$(code -d 'password=whatever-it-is' https://play.dev.example.test/api/v1/dev/gate)"

  printf '\n### with the password\n'
  local record old_key
  old_key=$(sql dev-postgres <<<"SELECT lp_key FROM landing_pages WHERE id = '$LP';" | tr -d '\r')
  record=$(app podman exec -w /app/apps/worker dev-worker node -e 'import("@ebooktrivia/core").then((c) => console.log(JSON.stringify(c.createDevAccess(process.argv[1]))))' "$PASSWORD" | tr -d '\r')
  sql dev-postgres <<<"INSERT INTO app_settings (key, value) VALUES ('dev.access_password', '$record') ON CONFLICT (key) DO UPDATE SET value = excluded.value;"
  expect "a wrong password is refused" 401 "$(code --data-urlencode 'password=not the password' https://play.dev.example.test/api/v1/dev/gate)"
  expect "the right one goes back to the page" "303 https://landing.dev.example.test/?cid=A1" \
    "$(curl_client -c /tmp/jar -o /dev/null -w '%{http_code} %{redirect_url}' --data-urlencode "password=$PASSWORD" --data-urlencode 'to=https://landing.dev.example.test/?cid=A1' https://play.dev.example.test/api/v1/dev/gate)"
  printf 'waiting for the copy to follow the new password\n'
  local html="" key=""
  for _ in $(seq 1 80); do
    html=$(curl_client -b /tmp/jar https://landing.dev.example.test/ || true)
    key=$(sql dev-postgres <<<"SELECT lp_key FROM landing_pages WHERE id = '$LP';" | tr -d '\r')
    [[ -n $key && $key != "$old_key" && $html == *"$key"* ]] && break
    sleep 1
  done
  if [[ -n $key && $key != "$old_key" ]]; then pass "a new password makes a new page key"; else fail "the page key did not change with the password"; fi
  if [[ $html == *"https://api.dev.example.test/sdk/v1.js\" data-lp=\"$key\""* && $html == *"release one"* ]]; then pass "the live landing page, calling the development API"; else fail "landing page: ${html:0:300}"; fi
  if [[ $html == *lp_vmsim0001* || $html == *//api.example.test* ]]; then fail "the page still names production"; else pass "nothing of production's address or key in it"; fi
  expect "play and order open too, one password for all" "307 404" "$(code -b /tmp/jar https://play.dev.example.test/) $(code -b /tmp/jar https://order.dev.example.test/abcdefghij0123456789)"

  printf '\n### the development API\n'
  local config
  config=$(curl_client -H 'Origin: https://landing.dev.example.test' "https://api.dev.example.test/api/v1/lp/$key/config")
  if [[ $config == *'"midtrans_env":"sandbox"'* && $config == *'"pixels":{}'* ]]; then pass "sandbox payments, no pixel"; else fail "config: $config"; fi
  sql dev-postgres <<<"UPDATE app_settings SET value = '\"production\"' WHERE key = 'midtrans.environment';"
  app systemctl --user restart dev-public.service
  config=$(curl_client -H 'Origin: https://landing.dev.example.test' "https://api.dev.example.test/api/v1/lp/$key/config")
  if [[ $config == *'"midtrans_env":"sandbox"'* ]]; then pass "still sandbox after someone sets production in its database"; else fail "no sandbox answer (the lock is open if it says production): $config"; fi
  expect "production's page key does not work here" 403 "$(code -H 'Origin: https://landing.dev.example.test' https://api.dev.example.test/api/v1/lp/lp_vmsim0001/config)"
  expect "the WAHA webhook is closed to other addresses" 404 "$(code -d '{}' https://api.dev.example.test/api/v1/webhooks/waha)"

  printf '\n### what was copied\n'
  expect "the leaderboard, masked" "S*** R***|0812-9876-****" "$(sql dev-postgres <<<"SELECT masked_name || '|' || masked_phone FROM play_leaderboard((SELECT id FROM programs WHERE slug = 'vm-sim'), 10);" | tr -d '\r')"
  expect "no real name or number" 0 "$(sql dev-postgres <<<"SELECT count(*) FROM players WHERE name LIKE '%Siti%' OR phone = '+6281298765432';" | tr -d '\r')"

  printf '\n### isolation\n'
  sim /opt/ebooktrivia/infra/devcopy/devcopy.sh status || fail "devcopy.sh status"
  expect "production is as before" 200 "$(code https://play.example.test/login)"
}

remove() {
  printf '\n### removal\n'
  sim /opt/ebooktrivia/infra/devcopy/devcopy.sh remove --data
  for _ in $(seq 1 30); do
    if [[ $(code https://play.example.test/login) == 200 ]]; then break; fi
    sleep 1
  done
  expect "production answers after the removal" 200 "$(code https://play.example.test/login)"
  expect "its login is gone from production" 0 "$(sql postgres <<<"SELECT count(*) FROM pg_roles WHERE rolname = 'ebt_devsync';" | tr -d '\r')"
  expect "no development container is left" "" "$(app podman ps -a --format '{{.Names}}' | grep '^dev-' || true)"
}

case ${1:-all} in
  install) install ;;
  check) check ;;
  remove) remove ;;
  all)
    install
    check
    remove
    # Again on the same machine: nothing of the first time may be in the way.
    install
    remove
    ;;
  *)
    printf 'usage: %s [all|install|check|remove]\n' "$0"
    exit 1
    ;;
esac
printf '\n%d failure(s)\n' "$FAILURES"
((FAILURES == 0))
