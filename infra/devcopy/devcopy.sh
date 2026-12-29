#!/usr/bin/env bash
# The development copy (docs/runbooks/development-mode.md): a second, separate set of containers next to production on the same VM, always on
# the payment sandboxes, behind one shared password. It has its own PostgreSQL and Valkey; dev-sync reads production through one function.
#
#   sudo infra/devcopy/devcopy.sh build            images localhost/ebooktrivia/{public,admin,admin-cli,worker}:dev and /srv/sdk-dev, from this checkout
#   sudo infra/devcopy/devcopy.sh install          config, units, database, logins; starts everything. Safe to run again (also after `build`)
#   sudo infra/devcopy/devcopy.sh owner <e-mail>   the console's first account; asks for a temporary password (once, after the first install)
#   sudo infra/devcopy/devcopy.sh status           what runs, and the proof that no development login gets into production
#   sudo infra/devcopy/devcopy.sh remove [--data]  stops and removes it, and takes its login out of production; --data also deletes its data
#
# Settings: /etc/ebooktrivia/devcopy.env (root, 0600) with DEV_DOMAIN=<domain>, next to production's provision.env.
#
# What it changes of production, undone by `remove`: a drop-in of caddy.container (three networks, the development sites) with one restart
# of Caddy, and the PostgreSQL login ebt_devsync, which may do nothing but call public.dev_export(). What stays after `remove` and does
# nothing alone: that function and its role dev_export, the pg_hba.conf line of the login, and the Caddyfile's import line. Production's
# app containers and database are never restarted.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
# shellcheck source=infra/provision/lib.sh
. "$REPO/infra/provision/lib.sh"
require_root
load_config "${EBT_PROVISION_CONFIG:-/etc/ebooktrivia/provision.env}"
APP=$CFG_APP_USER
MAIN=/etc/ebooktrivia
ETC=$MAIN/devcopy
UNITS=(dev-postgres dev-valkey dev-worker dev-public dev-admin dev-sync)
BUILD_LIMITS=(--memory=3g --cpu-shares=128)

DEV_DOMAIN=$(env_value "$MAIN/devcopy.env" DEV_DOMAIN)
[[ $DEV_DOMAIN =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die "$MAIN/devcopy.env must hold DEV_DOMAIN=<lowercase DNS name>"
[[ $DEV_DOMAIN != "$CFG_DOMAIN" ]] || die "DEV_DOMAIN is production's DOMAIN"

user_systemctl() { as_app systemctl --user "$@"; }
prod_psql() { as_app podman exec -i -u postgres postgres psql -X -q -v ON_ERROR_STOP=1 -d ebooktrivia "$@"; }
dev_psql() { as_app podman exec -i -u postgres dev-postgres psql -X -q -v ON_ERROR_STOP=1 -d ebooktrivia "$@"; }
stop_units() {
  local unit
  for unit in "${UNITS[@]}"; do user_systemctl stop "$unit.service" 2>/dev/null || true; done
}
quadlet_dir() { printf '%s/.config/containers/systemd' "$(app_home)"; }

# Next to live production: the copy itself is stopped for the time of the build (`install` starts it again), and the build gets a fixed
# share of the memory and the last claim on the processors.
build() {
  local target stage image old
  as_app test -r "$REPO/pnpm-lock.yaml" || die "$REPO is not readable by $APP"
  stop_units
  for target in worker public admin admin-cli; do
    image=localhost/ebooktrivia/$target:dev
    old=$(as_app podman image inspect --format '{{.Id}}' "$image" 2>/dev/null </dev/null || true)
    as_app podman build --pull=missing "${BUILD_LIMITS[@]}" -f "$REPO/infra/images/app/Containerfile" --target "$target" \
      --build-arg "ADMIN_ORIGIN=https://admin.$DEV_DOMAIN" -t "$image" "$REPO"
    # By id, and only what no other tag or container uses: never a prune, which could take production's previous images.
    if [[ -n $old && $old != "$(as_app podman image inspect --format '{{.Id}}' "$image" </dev/null)" ]]; then as_app podman image rm "$old" >/dev/null 2>&1 </dev/null || true; fi
  done
  ensure_dir /srv/sdk-dev 750 "$APP" "$APP"
  stage=$(as_app mktemp -d /srv/sdk-dev/.build.XXXXXX)
  as_app podman build --pull=missing "${BUILD_LIMITS[@]}" -f "$REPO/infra/images/app/Containerfile" --target sdk --output "type=local,dest=$stage" "$REPO"
  # Served with no-cache (dev.Caddyfile), so a file of the same version may be replaced here, unlike production's.
  # shellcheck disable=SC2016 # expands in the app user's shell
  app_sh 'chmod 0644 "$1"/* && for f in "$1"/*; do mv -f "$f" "/srv/sdk-dev/$(basename "$f")"; done && rmdir "$1"' "$stage"
  printf 'built the development images and SDK from %s\n' "$REPO"
}

# A sealing key pair per scope (base64url X25519), made here once: the development copy's own, so a secret sealed for production cannot be
# opened here and the other way round. The private half goes to the process that needs it, the public half to those that seal.
ensure_keys() {
  local scope file=$ETC/scope-keys.env pair name
  [[ -f $file ]] || put_file "$file" 600 root root </dev/null
  for scope in PAYMENT MESSAGING CONVERSIONS; do
    [[ -n $(env_value "$file" "SECRETS_${scope}_PRIVATE_KEY") ]] && continue
    # shellcheck disable=SC2016 # JavaScript
    # Made by the worker image's node, so the VM needs no openssl; the raw 32 bytes are the tail of each DER form.
    pair=$(as_app podman run --rm --network none localhost/ebooktrivia/worker:dev node -e '
      const { privateKey, publicKey } = require("node:crypto").generateKeyPairSync("x25519");
      const raw = (key, type) => key.export({ format: "der", type }).subarray(-32).toString("base64url");
      console.log(`${raw(privateKey, "pkcs8")} ${raw(publicKey, "spki")}`);' </dev/null)
    [[ $pair =~ ^[A-Za-z0-9_-]{43}\ [A-Za-z0-9_-]{43}$ ]] || die "no key pair was made for $scope"
    {
      cat "$file"
      printf 'SECRETS_%s_PRIVATE_KEY=%s\nSECRETS_%s_PUBLIC_KEY=%s\n' "$scope" "${pair% *}" "$scope" "${pair#* }"
    } >"$file.new"
    put_file "$file" 600 root root <"$file.new"
    rm -f "$file.new"
  done
  # shellcheck disable=SC2043
  for name in public:PAYMENT_PRIVATE public:MESSAGING_PUBLIC worker:PAYMENT_PRIVATE worker:MESSAGING_PRIVATE worker:CONVERSIONS_PRIVATE admin:PAYMENT_PUBLIC admin:MESSAGING_PUBLIC admin:CONVERSIONS_PUBLIC; do
    add_key "$ETC/${name%%:*}.env" "SECRETS_${name#*:}_KEY" "$(env_value "$file" "SECRETS_${name#*:}_KEY")"
  done
}
# add_key FILE KEY VALUE: KEY=VALUE in FILE, replaced when it differs.
add_key() {
  [[ $(env_value "$1" "$2") == "$3" ]] && return 0
  local rendered
  rendered=$( (grep -v "^$2=" "$1" || true) && printf '%s=%s' "$2" "$3")
  put_file "$1" 640 root "$APP" <<<"$rendered"
}

config() {
  local name dir
  ensure_dir "$ETC" 750 root "$APP"
  for dir in /srv/lp-dev /srv/lp-dev-admin /srv/data-dev /srv/sdk-dev; do ensure_dir "$dir" 750 "$APP" "$APP"; done
  for dir in deliverables images question-images; do app_ensure_dir "/srv/data-dev/$dir" 750; done
  for name in public admin worker migrate internal valkey postgres; do
    CFG_DOMAIN=$DEV_DOMAIN put_env_file "$ETC/$name.env" "$HERE/env/$name.env"
  done
  ensure_keys
  [[ -f $MAIN/postgres/dev-superuser.pass ]] || put_file "$MAIN/postgres/dev-superuser.pass" 640 root "$APP" < <(random_hex)
  put_file "$MAIN/postgres/dev-pg_hba.conf" 640 root "$APP" <"$HERE/files/pg_hba.conf"
  put_file "$MAIN/valkey/dev-users.acl" 640 root "$APP" < <(sed -e "s/@PUBLIC_SHA256@/$(sha256_hex "$(env_value "$ETC/public.env" VALKEY_PASSWORD)")/" \
    -e "s/@WORKER_SHA256@/$(sha256_hex "$(env_value "$ETC/worker.env" VALKEY_PASSWORD)")/" -e "s/@ADMIN_SHA256@/$(sha256_hex "$(env_value "$ETC/admin.env" VALKEY_PASSWORD)")/" \
    -e "s/@OPS_SHA256@/$(sha256_hex "$(env_value "$ETC/valkey.env" REDISCLI_AUTH)")/" "$REPO/infra/provision/files/valkey/users.acl.template")
  # dev-sync: production through ebt_devsync, the development server through its migrate login.
  local reader
  reader=$(env_value "$ETC/sync.env" DEV_SYNC_SOURCE_URL)
  put_file "$ETC/sync.env" 640 root "$APP" < <(printf '%s\n' "# Written by infra/devcopy/devcopy.sh: dev-sync (apps/worker/src/dev-sync.ts)." \
    "NODE_ENV=production" "LOG_LEVEL=info" "DOMAIN=$DEV_DOMAIN" "DEV_SYNC_SOURCE_URL=${reader:-postgres://ebt_devsync:$(random_hex)@postgres:5432/ebooktrivia}" \
    "DEV_SYNC_TARGET_URL=$(env_value "$ETC/migrate.env" DATABASE_URL)" "DEV_ACCESS_KEY=$(env_value "$ETC/public.env" DEV_ACCESS_KEY)")
  if ! ((${EBT_PROVISION_SIM:-0})); then restorecon -RF "$MAIN/postgres" "$MAIN/valkey"; fi
}

units() {
  local file name qdir
  qdir=$(quadlet_dir)
  for file in "$HERE"/quadlet/*; do
    name=$(basename "$file")
    app_put_file "$qdir/$name" 644 <"$file"
  done
  user_systemctl daemon-reload
}

# The one process production shares, last: an installation that stops earlier leaves nothing for Caddy to pick up at its next start.
caddy_files() {
  local qdir main=$MAIN/caddy/Caddyfile
  qdir=$(quadlet_dir)
  ensure_dir "$MAIN/caddy/sites" 750 root "$APP"
  put_file "$ETC/caddy.env" 640 root "$APP" < <(printf 'DEV_DOMAIN=%s\nDEV_WAHA_ALLOWED_CIDRS=%s\n' "$DEV_DOMAIN" "$CFG_WAHA_ALLOWED_CIDRS")
  put_file "$MAIN/caddy/sites/dev.Caddyfile" 640 root "$APP" <"$HERE/dev.Caddyfile"
  # Production's installed Caddyfile may be of a release from before the development copy. The line stays after a removal: it matches nothing then.
  if ! grep -q '^import /etc/caddy/sites/' "$main"; then
    local next
    next=$(cat "$main" && printf '\nimport /etc/caddy/sites/*.Caddyfile')
    put_file "$main" "$(stat -c %a "$main")" "$(stat -c %U "$main")" "$(stat -c %G "$main")" <<<"$next"
  fi
  app_ensure_dir "$qdir/caddy.container.d" 700
  app_put_file "$qdir/caddy.container.d/50-devcopy.conf" 644 <"$HERE/files/caddy-devcopy.conf"
  if ! ((${EBT_PROVISION_SIM:-0})); then restorecon -RF "$MAIN/caddy"; fi
  user_systemctl daemon-reload
}

# Caddy started before one of its files was written. Not "a file changed in this run": an installation that was interrupted before the
# restart must be finished by the next one.
caddy_is_behind() {
  local started newer
  started=$(as_app podman inspect --format '{{.State.StartedAt.Unix}}' caddy 2>/dev/null </dev/null) || return 0
  newer=$(find "$MAIN/caddy/Caddyfile" "$MAIN/caddy/sites/dev.Caddyfile" "$ETC/caddy.env" "$(quadlet_dir)/caddy.container.d/50-devcopy.conf" -newermt "@$started")
  [[ -n $newer ]]
}

# Takes the development sites out of Caddy's next start; the folder goes too unless production keeps a file of its own in it.
drop_caddy_files() {
  local dir
  dir=$(quadlet_dir)/caddy.container.d
  app_remove "$dir/50-devcopy.conf"
  # shellcheck disable=SC2016 # expands in the app user's shell
  app_sh '[[ ! -d $1 ]] || rmdir --ignore-fail-on-non-empty -- "$1"' "$dir"
  rm -f "$MAIN/caddy/sites/dev.Caddyfile"
  user_systemctl daemon-reload
}

# Production's side: the address rule of the reader, written into the SAME file (the container mounts the file itself, so a renamed copy
# would only be seen after a restart) and loaded with a reload, and the login with its one right.
production_reader() {
  local hba=$MAIN/postgres/pg_hba.conf password verifier
  if ! grep -qE '^host +ebooktrivia +ebt_devsync ' "$hba"; then
    local next
    next=$(sed '/^host .*ebt_migrate /a host    ebooktrivia  ebt_devsync   10.89.51.17/32   scram-sha-256' "$hba")
    # A half-written file would keep PostgreSQL from its next start: the copy goes back unless the new one is whole and valid.
    cp -p "$hba" "$hba.before-devcopy"
    if ! printf '%s\n' "$next" >"$hba" || [[ $(prod_psql -At -c "SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL" </dev/null) != 0 ]]; then
      cat "$hba.before-devcopy" >"$hba"
      die "$hba could not be extended; it is as before and nothing was reloaded"
    fi
    rm -f "$hba.before-devcopy"
    changed "$hba: ebt_devsync from 10.89.51.17"
  fi
  # Provisioning replaces the file, and the running container keeps the one it was started with.
  [[ $(prod_psql -At -c "SELECT count(*) FROM pg_hba_file_rules WHERE error IS NULL AND 'ebt_devsync' = ANY (user_name)" </dev/null) == 1 ]] ||
    die "production's PostgreSQL still reads its previous pg_hba.conf: restart postgres.service in a quiet hour, then run this again"
  prod_psql -c "SELECT pg_reload_conf()" >/dev/null </dev/null
  # The one function, from this checkout, so production needs no release for the development copy to follow it. One transaction, nothing else
  # changes; a later production migration creates the same role and function again.
  {
    printf '%s\n' "BEGIN; SET LOCAL client_min_messages = warning;" \
      "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dev_export') THEN CREATE ROLE dev_export NOLOGIN; END IF; END \$\$;" \
      "GRANT CONNECT ON DATABASE ebooktrivia TO dev_export; GRANT USAGE ON SCHEMA public TO dev_export; SET LOCAL ROLE migrator;"
    cat "$REPO/packages/db/sql/dev-export.sql"
    printf 'COMMIT;\n'
  } | prod_psql >/dev/null
  password=$(sed -E 's#^postgres://ebt_devsync:([0-9a-f]{64})@.*#\1#' <<<"$(env_value "$ETC/sync.env" DEV_SYNC_SOURCE_URL)")
  [[ $password =~ ^[0-9a-f]{64}$ ]] || die "$ETC/sync.env: DEV_SYNC_SOURCE_URL has no generated password"
  # Only a SCRAM verifier is sent, on stdin, never the password (as db-roles.sh does).
  # shellcheck disable=SC2016 # Python source: its $ signs are literal SCRAM separators
  verifier=$(EBT_SCRAM_PASSWORD=$password python3 -I -c '
import base64, hashlib, hmac, os
salt, n = os.urandom(16), 4096
salted = hashlib.pbkdf2_hmac("sha256", os.environ["EBT_SCRAM_PASSWORD"].encode(), salt, n)
stored = hashlib.sha256(hmac.new(salted, b"Client Key", "sha256").digest()).digest()
server = hmac.new(salted, b"Server Key", "sha256").digest()
b64 = lambda b: base64.b64encode(b).decode()
print(f"SCRAM-SHA-256${n}:{b64(salt)}${b64(stored)}:{b64(server)}")')
  [[ $verifier =~ ^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$ ]] || die "no SCRAM verifier was computed"
  prod_psql <<SQL
SET client_min_messages = warning;
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ebt_devsync') THEN CREATE ROLE ebt_devsync; END IF;
END \$\$;
ALTER ROLE ebt_devsync LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4 PASSWORD '$verifier';
ALTER ROLE ebt_devsync SET default_transaction_read_only = on;
ALTER ROLE ebt_devsync SET statement_timeout = '20s';
GRANT dev_export TO ebt_devsync WITH INHERIT TRUE, SET FALSE;
SQL
  ok "production login ebt_devsync: public.dev_export() only, read only"
}

start_and_wait() {
  user_systemctl restart "$1.service" || die "$1 did not start: journalctl SYSLOG_IDENTIFIER=$1"
  ok "$1 running"
}

install_all() {
  local image
  for image in worker public admin; do as_app podman image exists "localhost/ebooktrivia/$image:dev" || die "no $image:dev image: run '$0 build' first"; done
  production_answers || die "production's play page does not answer; nothing was changed"
  config
  units
  production_reader
  start_and_wait dev-postgres
  EBT_DB_CONTAINER=dev-postgres EBT_DB_ENV_DIR=$ETC "$REPO/infra/provision/db-roles.sh"
  user_systemctl start dev-migrate.service || die "the development migrations failed: journalctl SYSLOG_IDENTIFIER=dev-migrate"
  # The marker dev-sync demands before it writes; production never has this row (GL-61).
  dev_psql -c "INSERT INTO public.app_settings (key, value) VALUES ('deployment.environment', '\"development\"') ON CONFLICT (key) DO NOTHING" </dev/null
  # Production's WhatsApp numbers: a number added in the console starts at the small budget, before dev-sync has looked at it once
  # (DEV_NEW_CONTACT_CAP, apps/worker/src/dev-import.ts).
  dev_psql -c "ALTER TABLE public.waha_sessions ALTER COLUMN new_contact_cap SET DEFAULT 5" </dev/null
  for unit in dev-valkey dev-worker dev-sync dev-public dev-admin; do start_and_wait "$unit"; done
  caddy_files
  if caddy_is_behind; then
    # Checked with the installed files before the one shared process is touched: a broken site file must not take production down, neither
    # now nor at Caddy's next start.
    if ! check_caddy; then
      drop_caddy_files
      die "the Caddy configuration with the development sites does not validate; they were taken out again and Caddy was not touched"
    fi
    if ! user_systemctl restart caddy.service || ! production_answers; then
      drop_caddy_files
      user_systemctl restart caddy.service || true
      production_answers || die "PRODUCTION DOES NOT ANSWER, also without the development sites: journalctl SYSLOG_IDENTIFIER=caddy"
      die "production did not answer with the development sites; they were taken out again and it answers without them: journalctl SYSLOG_IDENTIFIER=caddy"
    fi
    changed "caddy restarted with the development sites"
  else
    ok "caddy unchanged"
  fi
  isolation
  printf '\nThe development copy runs: https://landing.%s/ (set the shared password first: https://admin.%s/)\n' "$DEV_DOMAIN" "$DEV_DOMAIN"
}

# With the Caddy version production has installed, which this checkout may be ahead of.
check_caddy() {
  caddy_validates "$(quadlet_dir)/caddy.container" "$MAIN/caddy.env" "$ETC/caddy.env" || return 1
  ok "Caddy configuration valid with the development sites"
}

# Production's own page, through the listeners of this host. systemd calls Caddy started before it has read its configuration, so "the
# restart worked" is only true once this answers.
production_answers() {
  local try
  for ((try = 0; try < 10; try++)); do
    if [[ $(curl -sk -m 2 -o /dev/null -w '%{http_code}' --resolve "play.$CFG_DOMAIN:443:127.0.0.1" "https://play.$CFG_DOMAIN/login" || true) == 200 ]]; then return 0; fi
    sleep 1
  done
  return 1
}

# From inside every development container, every login of production's PostgreSQL: the server must not even let it try a password. The one
# exception is dev-sync as ebt_devsync, which then holds no right on any table.
isolation() {
  local container line failed=0 admitted=0 rights
  for container in dev-public dev-admin dev-worker dev-sync; do
    while read -r line; do
      if [[ "$container $line" == "dev-sync ebt_devsync ADMITTED" ]]; then admitted=1; fi
      if [[ $line == *ADMITTED && "$container $line" != "dev-sync ebt_devsync ADMITTED" ]]; then
        printf 'FAIL     %s reaches production: %s\n' "$container" "$line"
        failed=1
      elif [[ ! $line =~ ^ebt_[a-z]+\ (refused|unreachable|ADMITTED)$ && $line != "postgres refused" && $line != "postgres unreachable" ]]; then
        printf 'FAIL     %s: the probe did not answer (%s)\n' "$container" "$line"
        failed=1
      fi
    done < <(as_app podman exec "$container" node -e "$(cat "$HERE/files/login-probe.js")" 10.89.51.2 postgres ebt_public ebt_admin ebt_worker ebt_internal ebt_migrate ebt_devsync 2>&1 </dev/null || printf 'no answer\n')
    ((failed)) || ok "$container has no way into production's database$([[ $container == dev-sync ]] && printf ' but public.dev_export()')"
  done
  rights=$(prod_psql -At -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'player_auth', 'admin_auth', 'drizzle') AND c.relkind IN ('r', 'p', 'v', 'S')
    AND has_table_privilege('ebt_devsync', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')" </dev/null)
  if [[ $rights == 0 ]]; then ok "ebt_devsync has no right on any production table"; else
    printf 'FAIL     ebt_devsync has rights on %s production tables\n' "$rights"
    failed=1
  fi
  ((failed == 0)) || die "the development copy is NOT isolated: run '$0 remove'"
  ((admitted)) || die "production's PostgreSQL does not let dev-sync in: nothing is copied (journalctl SYSLOG_IDENTIFIER=dev-sync)"
}

# The console's first account. The command takes the console's own address (the only one its login is admitted from), so the console is off
# for the time of the question. Not through as_app: that gives up the terminal the password is typed on.
owner() {
  local result=0
  [[ ${1:-} =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || die "usage: $0 owner <e-mail>"
  [[ -t 0 ]] || die "run this in a terminal (ssh -t): it asks for a password"
  trap : INT # Ctrl-C at the question must not leave the console stopped
  user_systemctl stop dev-admin.service
  (cd / && runuser -u "$APP" -- env -i PATH=/usr/bin:/bin TERM="${TERM:-xterm}" HOME="$(app_home)" XDG_RUNTIME_DIR="/run/user/$(id -u "$APP")" \
    podman run --rm -it --network dev-data:ip=10.89.61.13 --env-file "$ETC/admin.env" localhost/ebooktrivia/admin-cli:dev bootstrap-owner --email "$1" --name Owner) || result=1
  start_and_wait dev-admin
  ((result == 0)) || die "no account was created"
  printf 'sign in within 72 hours: https://admin.%s/login\n' "$DEV_DOMAIN"
}

remove_all() {
  local file qdir kind unit
  qdir=$(quadlet_dir)
  stop_units
  drop_caddy_files
  user_systemctl restart caddy.service || true
  production_answers || die "PRODUCTION DOES NOT ANSWER after the removal of the development sites: journalctl SYSLOG_IDENTIFIER=caddy"
  # The units that made the networks and volumes stay "active" otherwise, and a later install would not make them again.
  for kind in network volume; do
    for file in "$HERE"/quadlet/*."$kind"; do
      unit=$(basename "$file" ".$kind")-$kind
      user_systemctl stop "$unit.service" 2>/dev/null || true
    done
  done
  for file in "$HERE"/quadlet/*; do app_remove "$qdir/$(basename "$file")"; done
  user_systemctl daemon-reload
  prod_psql -c "DROP ROLE IF EXISTS ebt_devsync" </dev/null
  if [[ ${1:-} == --data ]]; then
    as_app podman volume rm -f dev-pgdata dev-valkeydata >/dev/null
    rm -rf -- "$ETC" /srv/lp-dev /srv/lp-dev-admin /srv/data-dev /srv/sdk-dev "$MAIN/postgres/dev-superuser.pass" "$MAIN/postgres/dev-pg_hba.conf" "$MAIN/valkey/dev-users.acl"
  fi
  as_app podman network rm dev-edge dev-data dev-admin dev-preflight >/dev/null 2>&1 || true
  printf 'the development copy is removed; production runs without it\n'
}

case ${1:-} in
  build) build ;;
  install) install_all ;;
  owner) owner "${2:-}" ;;
  status)
    for unit in "${UNITS[@]}" caddy; do printf '%-14s %s\n' "$unit" "$(user_systemctl is-active "$unit.service" || true)"; done
    isolation
    ;;
  remove) remove_all "${2:-}" ;;
  *) die "usage: $0 build | install | owner <e-mail> | status | remove [--data]" ;;
esac
