#!/usr/bin/env bash
# A Jupyter server on this (GPU) machine that why-reader can open notebooks on,
# reachable from anywhere at https://$NOTEBOOK_HOST through a Cloudflare named
# tunnel, behind Cloudflare Access (your login) and a Jupyter password.
#
#   scripts/gpu_notebook/setup.sh install   # venv, JupyterLab, torch, config, password, services
#   scripts/gpu_notebook/setup.sh tunnel    # named tunnel + DNS record for $NOTEBOOK_HOST
#   scripts/gpu_notebook/setup.sh start     # start both services (refuses without Access)
#   scripts/gpu_notebook/setup.sh status | check | stop | logs
#
# Settings (environment):
#   NOTEBOOK_HOST   public name, default notebook.openrnd.dev
#   NOTEBOOK_PORT   local port, default 8890 (bound to 127.0.0.1 only)
#   NOTEBOOK_ROOT   folder the notebooks live in, default ~/why-notebooks
#   NO_TORCH=1      skip installing PyTorch
#
# Jupyter never listens on the network: only cloudflared reaches it, and
# `start` checks that Cloudflare Access guards the hostname before it leaves
# the tunnel running.

set -euo pipefail

HOST="${NOTEBOOK_HOST:-notebook.openrnd.dev}"
PORT="${NOTEBOOK_PORT:-8890}"
ROOT_DIR="${NOTEBOOK_ROOT:-$HOME/why-notebooks}"
TUNNEL="${NOTEBOOK_TUNNEL:-why-notebook}"
HERE="$(cd "$(dirname "$0")" && pwd)"
BASE="$HOME/.local/share/why-notebook"
VENV="$BASE/venv"
CONF="$BASE/config"          # its own JUPYTER_CONFIG_DIR: leaves ~/.jupyter alone
CF_DIR="$HOME/.cloudflared"
UNITS="$HOME/.config/systemd/user"

say() { printf '\033[1m%s\033[0m\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

install() {
  command -v python3 >/dev/null || die "python3 is missing"
  mkdir -p "$BASE" "$CONF" "$ROOT_DIR" "$UNITS"

  say "Python environment in $VENV"
  if command -v uv >/dev/null; then
    [ -x "$VENV/bin/python" ] || uv venv -q "$VENV"
    PIP=(uv pip install -q --python "$VENV/bin/python")
  else
    [ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
    PIP=("$VENV/bin/pip" install -q)
  fi
  "${PIP[@]}" -U jupyterlab ipykernel ipywidgets numpy scipy matplotlib
  if [ "${NO_TORCH:-}" != 1 ]; then
    say "PyTorch (a few GB; NO_TORCH=1 skips it)"
    "${PIP[@]}" -U torch
  fi
  cp "$HERE/why_jupyter.py" "$BASE/why_jupyter.py"

  say "Jupyter config in $CONF"
  cat > "$CONF/jupyter_server_config.py" <<EOF
c = get_config()  # noqa: F821
c.ServerApp.ip = "127.0.0.1"            # cloudflared is the only way in
c.ServerApp.port = $PORT
c.ServerApp.port_retries = 0
c.ServerApp.open_browser = False
c.ServerApp.root_dir = "$ROOT_DIR"
c.ServerApp.jpserver_extensions = {"why_jupyter": True}
# Requests arrive with Host: $HOST through the tunnel.
c.ServerApp.allow_remote_access = True
c.ServerApp.trust_xheaders = True
c.ServerApp.allow_origin = ""           # no cross-origin API calls
c.IdentityProvider.token = ""           # password login only
c.PasswordIdentityProvider.password_required = True
c.ServerApp.terminals_enabled = True
EOF

  if ! grep -qs '"hashed_password"' "$CONF/jupyter_server_config.json"; then
    say "Choose the Jupyter password (asked once per browser, after the Cloudflare login)"
    JUPYTER_CONFIG_DIR="$CONF" "$VENV/bin/jupyter" server password
  fi

  cat > "$UNITS/why-notebook.service" <<EOF
[Unit]
Description=Jupyter for why-reader (127.0.0.1:$PORT)

[Service]
Environment=JUPYTER_CONFIG_DIR=$CONF
Environment=PYTHONPATH=$BASE
WorkingDirectory=$ROOT_DIR
ExecStart=$VENV/bin/jupyter lab
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  say "Installed. Next: $0 tunnel"
}

tunnel() {
  command -v cloudflared >/dev/null || die "cloudflared is missing. Install it with:
  curl -fsSL -o /tmp/cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb && sudo dpkg -i /tmp/cloudflared.deb"
  [ -f "$CF_DIR/cert.pem" ] || { say "Log in to Cloudflare (pick the openrnd.dev zone in the browser)"; cloudflared tunnel login; }
  tunnel_id() {
    cloudflared tunnel list -o json --name "$TUNNEL" \
      | python3 -c 'import json,sys; t=json.load(sys.stdin) or [{}]; print(t[0].get("id",""))'
  }
  ID="$(tunnel_id)"
  if [ -z "$ID" ]; then
    say "Creating tunnel $TUNNEL"
    cloudflared tunnel create "$TUNNEL"
    ID="$(tunnel_id)"
  fi
  [ -n "$ID" ] || die "could not find tunnel $TUNNEL"
  say "DNS: $HOST -> tunnel $TUNNEL"
  cloudflared tunnel route dns "$TUNNEL" "$HOST" || true   # fails harmlessly if the record exists
  mkdir -p "$UNITS"
  cat > "$CF_DIR/why-notebook.yml" <<EOF
tunnel: $ID
credentials-file: $CF_DIR/$ID.json
ingress:
  - hostname: $HOST
    service: http://127.0.0.1:$PORT
  - service: http_status:404
EOF
  cat > "$UNITS/why-notebook-tunnel.service" <<EOF
[Unit]
Description=Cloudflare tunnel $HOST -> why-reader Jupyter
After=network-online.target why-notebook.service

[Service]
ExecStart=$(command -v cloudflared) --no-autoupdate tunnel --config $CF_DIR/why-notebook.yml run
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  cat <<EOF

Now protect $HOST with Cloudflare Access (one time, in the dashboard):
  Zero Trust > Access > Applications > Add an application > Self-hosted
    Application domain: $HOST
    Session duration: 1 month (or what you like)
    Policy: Allow, Include > Emails > your email address
  Login method: the built-in "One-time PIN" works with no other setup.
Then: $0 start
EOF
}

# 0 when https://$HOST answers with a Cloudflare Access login and nothing else.
access_guarded() {
  local where
  where="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 15 "https://$HOST/api" || true)"
  case "$where" in
    30[0-9]\ https://*.cloudflareaccess.com/*) return 0 ;;
  esac
  echo "https://$HOST/api answered: ${where:-nothing}" >&2
  return 1
}

start() {
  [ -f "$UNITS/why-notebook.service" ] || die "run '$0 install' first"
  [ -f "$UNITS/why-notebook-tunnel.service" ] || die "run '$0 tunnel' first"
  systemctl --user enable --now why-notebook.service why-notebook-tunnel.service
  say "Waiting for the tunnel"
  for _ in $(seq 1 20); do access_guarded 2>/dev/null && break; sleep 3; done
  if ! access_guarded; then
    systemctl --user disable --now why-notebook-tunnel.service
    die "$HOST is not behind Cloudflare Access, so the tunnel was stopped. Add the Access application (see '$0 tunnel'), then run '$0 start' again."
  fi
  # Keep running after logout and start at boot.
  loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q yes || loginctl enable-linger "$USER" \
    || echo "Run 'sudo loginctl enable-linger $USER' so it keeps running when you are logged out."
  say "Running: https://$HOST"
  echo "In why-reader: Settings > GPU notebook > https://$HOST"
}

case "${1:-}" in
  install) install ;;
  tunnel) tunnel ;;
  start) start ;;
  stop) systemctl --user disable --now why-notebook-tunnel.service why-notebook.service ;;
  status) systemctl --user --no-pager status why-notebook.service why-notebook-tunnel.service || true ;;
  check) access_guarded && echo "OK: $HOST asks for the Cloudflare Access login" ;;
  logs) journalctl --user -u why-notebook -u why-notebook-tunnel -n 80 --no-pager ;;
  *) sed -n '2,20p' "$0"; exit 1 ;;
esac
