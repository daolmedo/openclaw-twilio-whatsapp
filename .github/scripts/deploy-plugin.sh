#!/usr/bin/env bash
# Installs one OpenClaw plugin release on every managed production instance,
# one instance at a time, through SSM Run Command (same transport as SAK's
# deploy-sak.sh). Per instance: download the exact release from S3, check its
# sha256 and version, back up openclaw.json, install, restart the gateway and
# verify (health, the plugin loaded in the "http server listening" line, the
# installed version). A failure reinstalls the previous version, restores the
# config, restarts, and stops the rollout before the next instance.
#
# An instance already on the version is skipped, so a push to main that does
# not bump the version deploys nothing. Plugin config changes are not part of
# a deploy: new options ship off by default and are turned on separately.
#
# Usage: deploy-plugin.sh <plugin-id> <version> <artifact-s3-uri> <sha256> <rollback-s3-template> [install flags]
#   rollback-s3-template: S3 URI of a previous release with {version} in it.
set -euo pipefail

PLUGIN_ID="${1:?plugin id}"
EXPECTED_VERSION="${2:?version}"
ARTIFACT_S3="${3:?artifact s3 uri}"
SHA256="${4:?sha256}"
ROLLBACK_S3_TEMPLATE="${5:?rollback s3 template}"
INSTALL_FLAGS="${6:-}"
AWS_REGION="${AWS_DEFAULT_REGION:-eu-west-2}"

mapfile -t INSTANCE_IDS < <(
  aws ec2 describe-instances \
    --region "$AWS_REGION" \
    --filters \
      "Name=instance-state-name,Values=running" \
      "Name=tag:cody:managed,Values=true" \
      "Name=tag:cody:environment,Values=production" \
    --query "Reservations[].Instances[].InstanceId" \
    --output text |
    tr '\t' '\n' |
    sed '/^$/d'
)

if (( ${#INSTANCE_IDS[@]} == 0 )); then
  echo "No running managed production instances found" >&2
  exit 1
fi

echo "Preflighting ${#INSTANCE_IDS[@]} managed instance(s)"
for instance_id in "${INSTANCE_IDS[@]}"; do
  connection_status="$(aws ssm get-connection-status --region "$AWS_REGION" --target "$instance_id" --query Status --output text)"
  if [[ "$connection_status" != "connected" ]]; then
    echo "$instance_id is not connected to Systems Manager (status: $connection_status)" >&2
    exit 1
  fi
  echo "$instance_id: SSM connected"
done

remote_script="$(cat <<'REMOTE_SCRIPT'
set -euo pipefail
H=/home/ubuntu
as_ubuntu() {
  sudo -u ubuntu env HOME="$H" XDG_RUNTIME_DIR=/run/user/1000 \
    PATH="$H/.local/node-v24.16.0-linux-x64/bin:$H/.npm-global/bin:/usr/local/bin:/usr/bin:/bin" "$@"
}
OC="$H/.npm-global/bin/openclaw"
WORK="$(mktemp -d)"
chmod 755 "$WORK"
trap 'rm -rf "$WORK"' EXIT

installed_version() {
  as_ubuntu "$OC" plugins list --json 2>/dev/null | PLUGIN_ID="$PLUGIN_ID" python3 -c '
import json, os, sys
data = json.load(sys.stdin)
items = data if isinstance(data, list) else data.get("plugins", [])
print(next((p.get("version") or "" for p in items if p.get("id") == os.environ["PLUGIN_ID"]), ""))'
}

fetch() { # s3-uri dest
  aws s3 cp "$1" "$2" --region eu-west-2 --quiet
  chmod 644 "$2"
}

install_tgz() {
  # Never pipe the install into head or similar: that kills it midway.
  as_ubuntu "$OC" plugins install "npm-pack:$1" --force $INSTALL_FLAGS > "$WORK/install.log" 2>&1 \
    && grep -q "Installed plugin" "$WORK/install.log"
}

restart_and_verify() { # expected-version
  local start log
  start="$(date -u +%FT%T)"
  as_ubuntu systemctl --user restart openclaw-gateway
  for _ in $(seq 1 100); do
    curl -sf -m 3 http://127.0.0.1:18789/health > /dev/null && break
    sleep 3
  done
  curl -sf -m 3 http://127.0.0.1:18789/health > /dev/null || { echo "gateway not healthy"; return 1; }
  log="/tmp/openclaw/openclaw-$(date -u +%F).log"
  for _ in $(seq 1 60); do
    if START="$start" PLUGIN_ID="$PLUGIN_ID" python3 - "$log" <<'PY'
import json, os, sys
start, plugin = os.environ["START"], os.environ["PLUGIN_ID"]
for line in open(sys.argv[1], errors="ignore"):
    try:
        entry = json.loads(line)
    except ValueError:
        continue
    message = str(entry.get("1") or entry.get("0") or "")
    if entry.get("_meta", {}).get("date", "") > start and "http server listening" in message and plugin in message:
        sys.exit(0)
sys.exit(1)
PY
    then
      break
    fi
    sleep 3
  done
  [ "$(installed_version)" = "$1" ] || { echo "installed version is $(installed_version), expected $1"; return 1; }
  return 0
}

fetch "$ARTIFACT_S3" "$WORK/release.tgz"
echo "$SHA256  $WORK/release.tgz" | sha256sum -c --quiet -
PACKAGE_VERSION="$(tar -xzOf "$WORK/release.tgz" package/package.json | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')"
test "$PACKAGE_VERSION" = "$EXPECTED_VERSION"

PREVIOUS="$(installed_version || true)"
if [ "$PREVIOUS" = "$EXPECTED_VERSION" ]; then
  echo "$PLUGIN_ID $EXPECTED_VERSION already installed; nothing to do"
  exit 0
fi
# A full disk makes the install or the gateway restart fail halfway and the
# rollback fail with it (Incidencias, 2026-11-12). Stop before touching anything.
FREE_KB="$(df -Pk "$H" | awk 'NR==2 {print $4}')"
if [ "$FREE_KB" -lt 1048576 ]; then
  echo "ABORTED: only $((FREE_KB / 1024)) MB free on $H (need 1024 MB). Nothing was changed; free disk space and re-run."
  exit 1
fi
BACKUP="$H/.openclaw/openclaw.json.bak-deploy-$PLUGIN_ID-$EXPECTED_VERSION"
cp -p "$H/.openclaw/openclaw.json" "$BACKUP"

rollback() {
  echo "FAILED: $1. Rolling back to ${PREVIOUS:-nothing}"
  sed -n '1,40p' "$WORK/install.log" 2>/dev/null || true
  if [ -n "$PREVIOUS" ]; then
    fetch "${ROLLBACK_S3_TEMPLATE//\{version\}/$PREVIOUS}" "$WORK/previous.tgz" \
      && install_tgz "$WORK/previous.tgz" || echo "reinstall of $PREVIOUS failed"
  fi
  cp -p "$BACKUP" "$H/.openclaw/openclaw.json"
  restart_and_verify "${PREVIOUS:-none}" && echo "rolled back to $PREVIOUS" || echo "ROLLBACK DID NOT VERIFY: check this instance by hand"
  exit 1
}

install_tgz "$WORK/release.tgz" || rollback "install"
restart_and_verify "$EXPECTED_VERSION" || rollback "verification"
echo "$PLUGIN_ID $PREVIOUS -> $EXPECTED_VERSION installed and verified"
REMOTE_SCRIPT
)"

parameters="$(
  jq -cn \
    --arg plugin_id "$PLUGIN_ID" \
    --arg expected_version "$EXPECTED_VERSION" \
    --arg artifact "$ARTIFACT_S3" \
    --arg sha256 "$SHA256" \
    --arg rollback "$ROLLBACK_S3_TEMPLATE" \
    --arg flags "$INSTALL_FLAGS" \
    --arg remote_script "$remote_script" \
    '{
      commands: [
        (
          "PLUGIN_ID=" + ($plugin_id | @sh) +
          " EXPECTED_VERSION=" + ($expected_version | @sh) +
          " ARTIFACT_S3=" + ($artifact | @sh) +
          " SHA256=" + ($sha256 | @sh) +
          " ROLLBACK_S3_TEMPLATE=" + ($rollback | @sh) +
          " INSTALL_FLAGS=" + ($flags | @sh) +
          " bash -c " + ($remote_script | @sh)
        )
      ],
      executionTimeout: ["1200"]
    }'
)"

command_id="$(
  aws ssm send-command \
    --region "$AWS_REGION" \
    --document-name "AWS-RunShellScript" \
    --comment "Deploy $PLUGIN_ID $EXPECTED_VERSION" \
    --instance-ids "${INSTANCE_IDS[@]}" \
    --max-concurrency "1" \
    --max-errors "0" \
    --timeout-seconds 600 \
    --parameters "$parameters" \
    --query "Command.CommandId" \
    --output text
)"
echo "SSM command: $command_id"

for _ in $(seq 1 360); do
  command_status="$(aws ssm list-commands --region "$AWS_REGION" --command-id "$command_id" --query "Commands[0].Status" --output text)"
  case "$command_status" in
    Success) break ;;
    Cancelled|Cancelling|Failed|TimedOut)
      echo "Deployment command ended with status: $command_status" >&2
      break
      ;;
  esac
  sleep 10
done

failed=0
for instance_id in "${INSTANCE_IDS[@]}"; do
  invocation="$(
    aws ssm get-command-invocation --region "$AWS_REGION" --command-id "$command_id" --instance-id "$instance_id" \
      --query "{Status:Status,Output:StandardOutputContent,Error:StandardErrorContent}" --output json 2>/dev/null ||
      echo '{"Status":"NotStarted","Output":"","Error":"not run: an earlier instance failed"}'
  )"
  echo "== $instance_id: $(echo "$invocation" | jq -r .Status)"
  echo "$invocation" | jq -r '.Output, .Error | select(length > 0)'
  if [[ "$(echo "$invocation" | jq -r .Status)" != "Success" ]]; then
    failed=1
  fi
done
exit "$failed"
