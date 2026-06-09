#!/usr/bin/env bash
# Register this app's URLs as callback + logout URLs on the shared workbench
# Cognito user pool client. Idempotent: re-running with no new URLs is a no-op.
#
# Append-only: this app's URLs are added; other apps' URLs on the shared client
# are never removed.
#
# Env vars (required): DEFAULT_URL, POOL_ID_SSM, CLIENT_ID_SSM, REGION
# Env vars (optional): APP_URL -- the custom-domain URL. Empty when the app has
#                      no custom domain; only DEFAULT_URL is registered then.
#
# IAM on the calling principal:
#   cognito-idp:DescribeUserPoolClient, cognito-idp:UpdateUserPoolClient on userpool/*
#   ssm:GetParameter on /amplify/shared/*

set -euo pipefail

APP_URL="${APP_URL:-}"
: "${DEFAULT_URL:?DEFAULT_URL is required}"
: "${POOL_ID_SSM:?POOL_ID_SSM is required}"
: "${CLIENT_ID_SSM:?CLIENT_ID_SSM is required}"
: "${REGION:?REGION is required}"

POOL_ID=$(aws ssm get-parameter --name "$POOL_ID_SSM" --region "$REGION" \
  --query 'Parameter.Value' --output text)
CLIENT_ID=$(aws ssm get-parameter --name "$CLIENT_ID_SSM" --region "$REGION" \
  --query 'Parameter.Value' --output text)

CLIENT=$(aws cognito-idp describe-user-pool-client \
  --user-pool-id "$POOL_ID" --client-id "$CLIENT_ID" --region "$REGION" \
  --output json)

# `unique` in jq sorts + dedups. Apply it to both sides so the equality
# check is order-insensitive (Cognito doesn't return URLs in sorted order).
CURRENT_CALLBACK=$(jq -c '.UserPoolClient.CallbackURLs // [] | unique' <<<"$CLIENT")
CURRENT_LOGOUT=$(jq -c '.UserPoolClient.LogoutURLs // [] | unique' <<<"$CLIENT")

# Add DEFAULT_URL always; add APP_URL only when the app has a custom domain.
# shellcheck disable=SC2016  # $c/$d are jq variables, not shell -- single quotes intended
merge='. + [$d] + (if $c == "" then [] else [$c] end) | unique'
NEW_CALLBACK=$(jq -c --arg c "$APP_URL" --arg d "$DEFAULT_URL" "$merge" <<<"$CURRENT_CALLBACK")
NEW_LOGOUT=$(jq -c --arg c "$APP_URL" --arg d "$DEFAULT_URL" "$merge" <<<"$CURRENT_LOGOUT")

if [ "$CURRENT_CALLBACK" = "$NEW_CALLBACK" ] && [ "$CURRENT_LOGOUT" = "$NEW_LOGOUT" ]; then
  echo "Cognito client URL lists already current; no update needed"
  exit 0
fi

# update-user-pool-client replaces the full client config -- omitted fields get
# reset to defaults, not preserved. Read-modify-write the entire payload.
PAYLOAD=$(jq --argjson cb "$NEW_CALLBACK" --argjson lo "$NEW_LOGOUT" '
  .UserPoolClient
  | .CallbackURLs = $cb
  | .LogoutURLs = $lo
  | del(.ClientSecret, .CreationDate, .LastModifiedDate)
' <<<"$CLIENT")

aws cognito-idp update-user-pool-client \
  --cli-input-json "$PAYLOAD" --region "$REGION" \
  --output json > /dev/null

echo "Registered on Cognito pool $POOL_ID client $CLIENT_ID:"
if [ -n "$APP_URL" ]; then
  echo "  + $APP_URL"
fi
echo "  + $DEFAULT_URL"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### Cognito callback registration"
    if [ -n "$APP_URL" ]; then
      echo "- Custom URL: $APP_URL"
    fi
    echo "- Default URL: $DEFAULT_URL"
    echo "- Pool: $POOL_ID, Client: $CLIENT_ID"
  } >> "$GITHUB_STEP_SUMMARY"
fi
