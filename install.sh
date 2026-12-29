#!/usr/bin/env bash
# Sysmate's guided setup. One line installs everything in Docker:
#   curl -fsSL https://raw.githubusercontent.com/onlinegill/Sysmate/main/install.sh | bash
# Or run ./install.sh from a copy of the repository. Safe to run again: it keeps .env and all data.
#   ./install.sh --setup    choose again how you reach Sysmate
set -euo pipefail

REPO=${SYSMATE_REPO:-onlinegill/Sysmate}
BRANCH=${SYSMATE_BRANCH:-main}

say() { printf '\n==> %s\n' "$1"; }
fail() { printf '\n%s\n' "$1" >&2; exit 1; }
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
setting() { sed -n "s/^$1=//p" .env | tail -1; }
set_setting() {
  grep -v "^$1=" .env > .env.new || true
  printf '%s=%s\n' "$1" "$2" >> .env.new
  mv .env.new .env
}
# Answers come from the terminal, because with `curl | bash` standard input is this script.
have_terminal() { { : < /dev/tty; } 2> /dev/null; }
ask() { # ask VARIABLE "Question" "default"
  local answer_
  if [ -n "$3" ]; then printf '%s [%s]: ' "$2" "$3" > /dev/tty; else printf '%s: ' "$2" > /dev/tty; fi
  IFS= read -r answer_ < /dev/tty || fail "Setup stopped."
  printf -v "$1" '%s' "${answer_:-$3}"
}
is_private() { [[ $1 =~ ^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.) ]]; }
addresses() {
  if command -v ip > /dev/null; then ip -o -4 addr show scope global | grep -vE ' (docker|br-|veth)' | sed -n 's/.* inet \([0-9.]*\).*/\1/p'
  elif command -v ifconfig > /dev/null; then ifconfig | sed -n 's/.*inet \([0-9.]*\) .*/\1/p' | grep -v '^127\.' || true; fi
}
compose() { "${docker_cmd[@]}" compose "$@"; }

warning() {
  cat << 'TEXT'

============================================================
  WARNING: PRIVATE SERVERS ONLY

  Do not install Sysmate on a public server.
  Its bots can run commands, change files and use your
  accounts. Keep it on a machine only you can reach: at
  home, in your office, or behind Tailscale or a VPN.
  Never open it to the internet.

  Sysmate is provided "as is", without warranty of any kind.
  The developer is not responsible for any damage, data
  loss, cost or security problem from using it. You use it
  at your own risk. The full terms are in LICENSE.
============================================================
TEXT
  local address
  for address in $(addresses); do
    if ! is_private "$address"; then
      public_address=$address
      printf '\n  This machine has a PUBLIC internet address: %s\n  Stop here unless a firewall blocks access to it.\n' "$address"
      break
    fi
  done
}

accept_warning() {
  public_address=
  warning
  [ "${SYSMATE_ACCEPT_RISK:-}" = yes ] && return
  have_terminal || fail "Read the warning above. To install without questions, set SYSMATE_ACCEPT_RISK=yes."
  local reply
  printf '\n' > /dev/tty
  ask reply 'Type "yes" if this is a private server and you accept this' ""
  case $reply in yes | YES | Yes) ;; *) fail "Nothing was installed." ;; esac
}

# Run through `curl | bash`: get the files, then carry on from the copy on disk.
fetch_and_continue() {
  accept_warning
  local folder=${SYSMATE_DIR:-$HOME/sysmate}
  if [ -e "$folder" ] && [ ! -f "$folder/deploy/sysmate-passwd.mjs" ]; then fail "$folder already exists and isn't Sysmate. Set SYSMATE_DIR to another folder."; fi
  if [ ! -e "$folder" ]; then
    say "Downloading Sysmate to $folder"
    if command -v git > /dev/null 2>&1 && git --version > /dev/null 2>&1; then
      git clone --quiet --depth 1 --branch "$BRANCH" "https://github.com/$REPO.git" "$folder"
    else
      local part="$folder.download"
      mkdir -p "$part"
      curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH" | tar -xz -C "$part" --strip-components 1
      mv "$part" "$folder"
    fi
  else
    say "Using the copy already in $folder"
  fi
  SYSMATE_ACCEPT_RISK=yes SYSMATE_WARNING_SHOWN=1 exec bash "$folder/install.sh" "$@"
}

install_docker() {
  if ! command -v docker > /dev/null; then
    [ "$(uname -s)" = Linux ] || fail "Install Docker first, then run this again: https://docs.docker.com/get-docker/"
    say "Installing Docker"
    curl -fsSL https://get.docker.com | as_root sh
  fi
  docker_cmd=(docker)
  if ! docker info > /dev/null 2>&1; then
    if [ "$(uname -s)" = Linux ]; then as_root systemctl start docker 2> /dev/null || true; fi
    if ! docker info > /dev/null 2>&1; then
      [ "$(uname -s)" = Linux ] || fail "Docker isn't running. Start it, then run this again."
      # Keeps the settings this script passes along, such as TS_AUTHKEY, which sudo would drop.
      docker_cmd=(sudo --preserve-env=TS_AUTHKEY,COMPOSE_PROJECT_NAME,SYSMATE_IMAGE docker)
      "${docker_cmd[@]}" info > /dev/null 2>&1 || fail "Docker isn't running. Start it, then run this again."
    fi
  fi
  compose version > /dev/null 2>&1 || fail "Docker Compose is required: https://docs.docker.com/compose/install/"
}

allow_chrome_sandbox() {
  # Chrome's sandbox needs unprivileged user namespaces on the host. Never --no-sandbox.
  if command -v sysctl > /dev/null 2>&1 \
    && sysctl kernel.apparmor_restrict_unprivileged_userns 2> /dev/null | grep -q '= 1$'; then
    say "Allowing Chrome's sandbox on this host"
    if as_root sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 > /dev/null; then
      echo kernel.apparmor_restrict_unprivileged_userns=0 | as_root tee /etc/sysctl.d/99-sysmate.conf > /dev/null
    else
      echo "Sysmate's browser needs this once: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0" >&2
    fi
  fi
}

create_settings() {
  say "Creating settings"
  cp .env.example .env
  set_setting POSTGRES_PASSWORD "$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 40 || true)"
  # Anything set when running this script goes into .env, such as SYSMATE_HTTP_PORT=8080 ./install.sh
  local name
  for name in SYSMATE_HTTP_PORT SYSMATE_PUBLIC_ORIGIN SYSMATE_PROJECTS_PATH SYSMATE_MODEL_BASE_URL SYSMATE_OWNER_USERNAME SYSMATE_OWNER_NAME ENGINES TZ; do
    if [ -n "${!name+set}" ]; then set_setting "$name" "${!name}"; fi
  done
  set_setting SYSMATE_SETUP pending
}

choose_access() {
  access=${SYSMATE_ACCESS:-}
  if [ -z "$access" ] && { [ -n "$(setting SYSMATE_PUBLIC_ORIGIN)" ] && [ "$reconfigure" = 0 ]; }; then access=keep; fi
  if [ -z "$access" ] && ! have_terminal; then access=local; fi
  if [ -z "$access" ]; then
    cat << 'TEXT'

Step 1 of 2: How will you open Sysmate?

  1) Tailscale (recommended)
     Private HTTPS address for your own phone and computers.
     Tailscale is included. You only need a free account.
  2) Your own domain, with HTTPS
  3) Only on this computer

TEXT
    local reply
    while [ -z "$access" ]; do
      ask reply "Choose 1, 2 or 3" 1
      case $reply in 1) access=tailscale ;; 2) access=domain ;; 3) access=local ;; esac
    done
  fi
  case $access in
    tailscale) set_up_tailscale ;;
    domain) set_up_domain ;;
    local) set_setting SYSMATE_PUBLIC_ORIGIN "" && set_setting COMPOSE_PROFILES "" ;;
    keep) ;;
    *) fail "SYSMATE_ACCESS must be tailscale, domain or local." ;;
  esac
}

tailscale_status() { compose exec -T tailscale tailscale status --json 2> /dev/null || true; }
status_value() { sed -n "s/^[[:space:]]*\"$1\": \"\(.*\)\",*\$/\1/p" | head -1; }

set_up_tailscale() {
  say "Setting up Tailscale"
  mkdir -p deploy/generated/tailscale
  chmod 755 deploy/generated deploy/generated/tailscale
  # HTTPS on the tailnet only. There is no AllowFunnel here, so it is never public.
  cat > deploy/generated/tailscale/serve.json << JSON
{
  "TCP": { "443": { "HTTPS": true } },
  "Web": { "\${TS_CERT_DOMAIN}:443": { "Handlers": { "/": { "Proxy": "http://sysmate:$port" } } } }
}
JSON
  chmod 644 deploy/generated/tailscale/serve.json
  compose --profile tailscale up -d tailscale

  local status state link shown= name tries=0
  while :; do
    status=$(tailscale_status)
    state=$(printf '%s\n' "$status" | status_value BackendState)
    [ "$state" != Running ] || break
    link=$(printf '%s\n' "$status" | status_value AuthURL)
    if [ -n "$link" ] && [ "$link" != "$shown" ]; then
      printf '\n  Open this link and sign in to Tailscale (new accounts are free):\n\n    %s\n\n  Waiting for you to approve this machine...\n' "$link"
      shown=$link
    fi
    tries=$((tries + 1))
    [ "$tries" -lt 300 ] || fail "Tailscale wasn't connected. Run this again when you're ready: ./install.sh"
    sleep 2
  done

  name=$(printf '%s\n' "$status" | status_value DNSName)
  name=${name%.}
  # The private address needs two switches in the Tailscale account: MagicDNS and HTTPS.
  tries=0
  while [ -z "$name" ] || ! printf '%s\n' "$status" | grep -A1 '"CertDomains": \[' | grep -q '"'; do
    if [ "$tries" = 0 ]; then
      cat << 'TEXT'

  Tailscale is connected. Two switches are still off. Open
    https://login.tailscale.com/admin/dns
  and turn on "MagicDNS", then "HTTPS Certificates".
  Waiting for them...
TEXT
    fi
    tries=$((tries + 1))
    [ "$tries" -lt 300 ] || fail "MagicDNS and HTTPS weren't turned on. Turn them on, then run this again: ./install.sh"
    sleep 2
    status=$(tailscale_status)
    name=$(printf '%s\n' "$status" | status_value DNSName)
    name=${name%.}
  done
  set_setting COMPOSE_PROFILES tailscale
  set_setting SYSMATE_PUBLIC_ORIGIN "https://$name"
  echo "  Connected. Sysmate's address will be https://$name"
}

set_up_domain() {
  local domain=${SYSMATE_DOMAIN:-} mode=${SYSMATE_CERTIFICATE:-} reply bind= address tls=
  while ! [[ $domain =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$ ]]; do
    [ -z "$domain" ] || echo "That isn't a domain name. For example: sysmate.example.com" >&2
    have_terminal || fail "Set SYSMATE_DOMAIN, for example SYSMATE_DOMAIN=sysmate.example.com"
    ask domain "Your domain, for example sysmate.example.com" ""
    domain=$(printf '%s' "$domain" | tr 'A-Z' 'a-z' | sed -e 's#^https*://##' -e 's#/.*$##' -e 's/[[:space:]]//g')
  done
  if [ -z "$mode" ] && have_terminal; then
    cat << 'TEXT'

  Which HTTPS certificate?

  1) Private (recommended)
     Nothing is opened to the internet. Each of your devices has
     to trust one file, once.
  2) Let's Encrypt
     Trusted everywhere, but ports 80 and 443 must be reachable
     from the internet, so strangers can reach your sign-in page.
  3) I already run a reverse proxy that handles HTTPS

TEXT
    while [ -z "$mode" ]; do
      ask reply "Choose 1, 2 or 3" 1
      case $reply in 1) mode=private ;; 2) mode=letsencrypt ;; 3) mode=proxy ;; esac
    done
    if [ "$mode" = letsencrypt ]; then
      ask reply 'This puts the sign-in page on the public internet. Type "yes" to accept that' ""
      case $reply in yes | YES | Yes) ;; *) mode=private && echo "Using a private certificate instead." ;; esac
    fi
  fi
  case ${mode:=private} in private) tls="    tls internal" ;; letsencrypt | proxy) ;; *) fail "SYSMATE_CERTIFICATE must be private, letsencrypt or proxy." ;; esac

  set_setting SYSMATE_PUBLIC_ORIGIN "https://$domain"
  if [ "$mode" = proxy ]; then
    set_setting COMPOSE_PROFILES ""
    printf '\n  Point your proxy at http://127.0.0.1:%s. It must pass the original Host header and WebSockets.\n' "$port"
    return
  fi
  if [ "$mode" = letsencrypt ]; then
    bind=0.0.0.0
  else
    # Docker's ports skip most host firewalls, so a private certificate only listens on private addresses.
    bind=${SYSMATE_HTTPS_BIND:-0.0.0.0}
    if [ -n "$public_address" ] && [ -z "${SYSMATE_HTTPS_BIND:-}" ]; then
      bind=
      for address in $(addresses); do if is_private "$address"; then bind=$address && break; fi; done
      [ -n "$bind" ] || fail "This machine only has a public address. Choose Tailscale instead: ./install.sh"
    fi
  fi
  set_setting SYSMATE_HTTPS_BIND "$bind"
  mkdir -p deploy/generated/caddy
  printf '%s {\n%s\n    reverse_proxy sysmate:%s\n}\n' "$domain" "$tls" "$port" > deploy/generated/caddy/Caddyfile
  chmod 755 deploy/generated deploy/generated/caddy
  chmod 644 deploy/generated/caddy/Caddyfile
  set_setting COMPOSE_PROFILES domain
}

choose_basics() {
  [ -z "${SYSMATE_OWNER_USERNAME:-}" ] && have_terminal && [ -z "${SYSMATE_ACCESS:-}" ] || return 0
  printf '\nStep 2 of 2: Your account and files\n\n'
  local reply=
  while ! [[ $reply =~ ^[a-z0-9_.-]{2,32}$ ]]; do
    [ -z "$reply" ] || echo "Use 2 to 32 small letters, numbers, dots or dashes." >&2
    ask reply "Username you'll sign in with" admin
  done
  set_setting SYSMATE_OWNER_USERNAME "$reply"
  ask reply "Folder the bots may work in" "$(setting SYSMATE_PROJECTS_PATH)"
  case $reply in "~"/*) reply=$HOME/${reply#"~/"} ;; /* | ./*) ;; *) reply=./$reply ;; esac
  set_setting SYSMATE_PROJECTS_PATH "$reply"
}

main() {
  # Read through a pipe there is no file here; next to deploy/sysmate-passwd.mjs we are in the repository.
  local here
  here=$(cd "$(dirname "${BASH_SOURCE[0]:-/nonexistent/x}")" 2> /dev/null && pwd || true)
  if [ -z "${BASH_SOURCE[0]:-}" ] || [ ! -f "$here/deploy/sysmate-passwd.mjs" ]; then fetch_and_continue "$@"; fi
  cd "$here"
  # .env holds secrets; keep every file this script writes owner-only, on first run and re-runs.
  umask 077

  reconfigure=0
  public_address=
  case ${1:-} in --setup) reconfigure=1 ;; "") ;; *) fail "Usage: ./install.sh [--setup]" ;; esac
  if [ ! -f .env ] && [ "${SYSMATE_WARNING_SHOWN:-}" != 1 ]; then accept_warning
  else for address in $(addresses); do if ! is_private "$address"; then public_address=$address; fi; done; fi

  install_docker
  allow_chrome_sandbox
  [ -f .env ] || create_settings
  port=$(setting SYSMATE_HTTP_PORT)
  port=${port:-9797}
  if [ "$(setting SYSMATE_SETUP)" = pending ] || [ "$reconfigure" = 1 ]; then
    choose_access
    if [ "$reconfigure" = 0 ]; then choose_basics; fi
    # Changed your mind? The way in you no longer use is taken down; its data is kept.
    case $(setting COMPOSE_PROFILES) in tailscale) unused=(caddy) ;; domain) unused=(tailscale) ;; *) unused=(tailscale caddy) ;; esac
    compose --profile tailscale --profile domain rm --stop --force "${unused[@]}" > /dev/null 2>&1 || true
    set_setting SYSMATE_SETUP done
  fi

  projects=$(setting SYSMATE_PROJECTS_PATH)
  projects=${projects:-./projects}
  mkdir -p "$projects"
  # Sysmate runs as user 1000 in the container and must be able to write here.
  if [ "$(uname -s)" = Linux ] && [ "$(id -u)" != 1000 ]; then
    if [ "$(stat -c %u "$projects")" = 1000 ]; then
      # Yours to open too, not only Sysmate's.
      [ -w "$projects" ] || { as_root chgrp "$(id -g)" "$projects" && as_root chmod 2775 "$projects"; } 2> /dev/null || true
    # A folder that already holds files keeps its owner.
    elif [ -z "$(ls -A "$projects")" ]; then as_root chown "1000:$(id -g)" "$projects" 2> /dev/null && as_root chmod 2775 "$projects" || echo "Run: sudo chown 1000:$(id -g) $projects && sudo chmod 2775 $projects" >&2
    else echo "Bots can only change files in $projects that user 1000 can write." >&2; fi
  fi

  say "Building and starting Sysmate. The first time takes several minutes."
  compose up -d --build --remove-orphans || fail "Docker couldn't start everything; its message is above.
If it says a port is already in use, another program has it. For Sysmate itself, change SYSMATE_HTTP_PORT
in .env. For your own domain, Sysmate needs 80 and 443: free them, or run ./install.sh --setup and
choose Tailscale or your own proxy."

  say "Waiting for Sysmate to be ready"
  ready=
  for _ in $(seq 1 90); do
    if curl -fsS -o /dev/null -m 3 -H "Host: 127.0.0.1:$port" "http://127.0.0.1:$port/health" 2> /dev/null; then ready=1; break; fi
    sleep 2
  done
  [ -n "$ready" ] || fail "Sysmate didn't start. See: docker compose logs sysmate"

  # Docker on a Mac runs in a Linux VM, where the host-side fix above can't reach. Say so instead
  # of letting the first browser task fail.
  chrome=$(compose exec -T sysmate timeout 20 chromium --headless --dump-dom about:blank 2>&1 || true)
  if [[ $chrome == *"No usable sandbox"* ]]; then
    echo "Everything works except the bots' browser: this Docker blocks Chrome's sandbox." >&2
    echo "Allow it on the machine Docker runs on, then run this again:" >&2
    if command -v colima > /dev/null 2>&1; then
      echo "  colima ssh -- sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0" >&2
    else
      echo "  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0" >&2
    fi
  fi
  finish
}

finish() {
  local origin url bootstrap seed profile username host
  origin=$(setting SYSMATE_PUBLIC_ORIGIN)
  url=${origin:-http://127.0.0.1:$port}
  profile=$(setting COMPOSE_PROFILES)
  username=$(setting SYSMATE_OWNER_USERNAME)
  bootstrap=$(curl -fsS -m 5 -H "Host: 127.0.0.1:$port" "http://127.0.0.1:$port/v1/auth/bootstrap" || true)

  printf '\n============================================================\n'
  printf '  Sysmate is ready\n\n'
  printf '  Open:      %s\n' "$url"
  if [[ $bootstrap == *'"needsSetup":true'* ]]; then
    printf '  Username:  %s\n' "${username:-admin}"
    # The temporary password is never sent to the browser; read the seed file from the container.
    seed=$(compose exec -T sysmate cat /data/config/password 2> /dev/null || true)
    if [ -n "$seed" ]; then
      printf '  Password:  %s\n\n' "$seed"
      printf '  This password is temporary. You will set your own at first sign-in.\n'
    else
      printf '  Sign in with the password you set in .env (SYSMATE_PASSWORD), or run:\n'
      printf '    docker compose exec sysmate sysmate-passwd NEWPASSWORD && docker compose restart sysmate\n'
    fi
  else
    printf '\n  Your password is already set. Forgot it?\n'
    printf '    docker compose exec sysmate sysmate-passwd NEWPASSWORD && docker compose restart sysmate\n'
  fi
  if [ "$profile" = tailscale ]; then
    printf '\n  On your phone or computer, install Tailscale and sign in to the\n  same account, then open the address above. The first visit can\n  take a minute while the certificate is made.\n'
  elif [ "$profile" = domain ]; then
    printf '\n  Point %s at this machine in your DNS.\n' "${origin#https://}"
    if grep -q 'tls internal' deploy/generated/caddy/Caddyfile; then
      for _ in 1 2 3 4 5 6 7 8 9 10; do
        if compose cp caddy:/data/caddy/pki/authorities/local/root.crt sysmate-root.crt > /dev/null 2>&1; then break; fi
        sleep 1
      done
      if [ -f sysmate-root.crt ]; then
        chmod 644 sysmate-root.crt
        printf '  Then copy this file to each device and trust it as a certificate\n  authority:\n    %s/sysmate-root.crt\n' "$PWD"
      fi
    fi
  elif [ -z "$origin" ] && [ -n "${SSH_CONNECTION:-}" ]; then
    host=$(printf '%s' "$SSH_CONNECTION" | awk '{print $3}')
    printf '\n  Sysmate only listens on this machine. From your own computer run:\n'
    printf '    ssh -L %s:127.0.0.1:%s %s@%s\n' "$port" "$port" "$(id -un)" "$host"
    printf '  then open the address above.\n'
  fi
  printf '\n  Change how you reach it: %s/install.sh --setup\n' "$PWD"
  printf '============================================================\n'
}

# Everything runs from here, so a download cut short runs nothing.
main "$@"
