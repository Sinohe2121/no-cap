#!/usr/bin/env bash
# Associate an Amplify Hosting app with a workbench custom subdomain (claim-once).
#
# The subdomain is the optional `subdomain:` key in .workbench.yml at the repo
# root. Claim-once: an app moves from no-subdomain to a subdomain once, on the
# deploy after the key is first set. Once an Amplify domain association exists
# it is used as-is and a later .workbench.yml change is NOT reconciled against
# it -- renames are a manual infra operation (see docs/architecture.md).
#
# Custom domains are main-only. On any non-main branch (e.g. a staging preview)
# this script emits the Amplify branch URL and makes no domain API calls.
#
# Env vars (required): APP_ID, REGION
# Env vars (optional): DOMAIN (default: workbench.envoy.build)
#                      BRANCH_NAME (default: main)
#
# Step outputs: custom_url (empty when no custom domain), default_url

set -euo pipefail

: "${APP_ID:?APP_ID is required}"
: "${REGION:?REGION is required}"
DOMAIN="${DOMAIN:-workbench.envoy.build}"
BRANCH_NAME="${BRANCH_NAME:-main}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.github/scripts/lib-workbench-config.sh
. "$SCRIPT_DIR/lib-workbench-config.sh"

DEFAULT_URL="https://$BRANCH_NAME.$APP_ID.amplifyapp.com"

# emit <custom_url-or-empty>: write step outputs + a log line, then exit 0.
emit() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    {
      echo "custom_url=${1:-}"
      echo "default_url=$DEFAULT_URL"
    } >> "$GITHUB_OUTPUT"
  fi
  echo "Default URL: $DEFAULT_URL"
  if [ -n "${1:-}" ]; then
    echo "Custom URL:  $1"
  else
    echo "Custom URL:  (none -- using the Amplify default URL)"
  fi
  exit 0
}

if [ "$BRANCH_NAME" != "main" ]; then
  echo "Branch '$BRANCH_NAME' is not main -- custom domains are main-only; serving at the Amplify branch URL."
  emit ""
fi

parse_workbench_subdomain   # sets WB_SUBDOMAIN

# Existing Amplify domain association, if any.
EXISTING_PREFIX=$(aws amplify get-domain-association \
  --app-id "$APP_ID" --domain-name "$DOMAIN" --region "$REGION" \
  --query 'domainAssociation.subDomains[0].subDomainSetting.prefix' \
  --output text 2>/dev/null || true)
if [ "$EXISTING_PREFIX" = "None" ]; then
  EXISTING_PREFIX=""
fi

# Branch 1: a domain association already exists -- claim-once, keep it.
if [ -n "$EXISTING_PREFIX" ]; then
  if [ -n "$WB_SUBDOMAIN" ] && [ "$WB_SUBDOMAIN" != "$EXISTING_PREFIX" ]; then
    echo "::warning file=.workbench.yml::App already serves ${EXISTING_PREFIX}.${DOMAIN}; .workbench.yml requests '${WB_SUBDOMAIN}'. Subdomain renames are not automated -- keeping the existing subdomain. Contact infra to change it."
  fi
  echo "Using existing domain association: ${EXISTING_PREFIX}.${DOMAIN}"
  emit "https://${EXISTING_PREFIX}.${DOMAIN}"
fi

# Branch 2: no association and no subdomain requested -- Amplify default URL.
if [ -z "$WB_SUBDOMAIN" ]; then
  echo "No subdomain set in .workbench.yml -- deploying to the Amplify default URL."
  emit ""
fi

# Branch 3: no association, subdomain requested -- validate, collision-check, claim.
validate_subdomain "$WB_SUBDOMAIN"

# Best-effort collision pre-check across other workbench apps.
if other_apps=$(aws amplify list-apps --region "$REGION" \
      --query 'apps[].appId' --output text 2>/dev/null); then
  for other in $other_apps; do
    if [ "$other" = "$APP_ID" ]; then
      continue
    fi
    other_prefix=$(aws amplify get-domain-association \
      --app-id "$other" --domain-name "$DOMAIN" --region "$REGION" \
      --query 'domainAssociation.subDomains[0].subDomainSetting.prefix' \
      --output text 2>/dev/null || true)
    if [ "$other_prefix" = "$WB_SUBDOMAIN" ]; then
      other_name=$(aws amplify get-app --app-id "$other" --region "$REGION" \
        --query 'app.name' --output text 2>/dev/null || echo "$other")
      echo "::error file=.workbench.yml::Subdomain '${WB_SUBDOMAIN}' is already in use by app '${other_name}'. Choose a different name."
      exit 1
    fi
  done
else
  echo "::warning::Could not list apps for the subdomain collision pre-check. Proceeding; Amplify rejects a genuine collision at create time."
fi

echo "Claiming ${WB_SUBDOMAIN}.${DOMAIN} ..."
if ! create_output=$(aws amplify create-domain-association \
      --app-id "$APP_ID" \
      --domain-name "$DOMAIN" \
      --sub-domain-settings "prefix=${WB_SUBDOMAIN},branchName=main" \
      --region "$REGION" 2>&1); then
  if echo "$create_output" | grep -qiE "already exists|already associated"; then
    echo "Domain association already exists (race with a prior run): $create_output"
  else
    echo "::error::create-domain-association failed: $create_output" >&2
    exit 1
  fi
fi

# Poll until the association leaves the initial provisioning states. Tolerate
# transient API errors: the association is already created, so a blip here must
# not hard-fail the deploy -- an empty status just falls through and retries.
STATUS=""
for _ in {1..20}; do
  STATUS=$(aws amplify get-domain-association \
    --app-id "$APP_ID" --domain-name "$DOMAIN" --region "$REGION" \
    --query 'domainAssociation.domainStatus' --output text 2>/dev/null || echo "")
  if [ "$STATUS" = "FAILED" ]; then
    REASON=$(aws amplify get-domain-association \
      --app-id "$APP_ID" --domain-name "$DOMAIN" --region "$REGION" \
      --query 'domainAssociation.statusReason' --output text 2>/dev/null || echo "(reason unavailable)")
    echo "::error::Amplify domain association is in FAILED state: $REASON"
    exit 1
  fi
  case "$STATUS" in
    PENDING_VERIFICATION | AWAITING_APP_CNAME | AVAILABLE) break ;;
  esac
  sleep 6
done

case "$STATUS" in
  PENDING_VERIFICATION | AWAITING_APP_CNAME | AVAILABLE) ;;
  *)
    echo "::warning::Domain association for ${WB_SUBDOMAIN}.${DOMAIN} has not reached a verified state yet (last status: ${STATUS:-unknown}). It keeps provisioning in the background; re-check on the next deploy."
    ;;
esac

CUSTOM_URL="https://${WB_SUBDOMAIN}.${DOMAIN}"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### Custom domain claimed"
    echo "- **Custom URL:** $CUSTOM_URL"
    echo "- **Amplify URL:** $DEFAULT_URL"
    echo "- Status: $STATUS"
    echo "- Provisioning (ACM cert + CDN) finishes ~5-15 min after this deploy; use the Amplify URL until then."
  } >> "$GITHUB_STEP_SUMMARY"
fi
emit "$CUSTOM_URL"
