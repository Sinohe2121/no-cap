#!/usr/bin/env bash
# Shared helpers for .workbench.yml -- sourced, not executed directly.
# Used by associate-custom-domain.sh (deploy) and validate.yml (PR checks).
#
# Requires yq (mikefarah), pre-installed on GitHub-hosted ubuntu runners.

# parse_workbench_subdomain
#   Reads ./.workbench.yml and sets WB_SUBDOMAIN to the `subdomain` value.
#   WB_SUBDOMAIN is empty when the file is absent, empty, or comment-only, when
#   the `subdomain` key is absent, or when its value is empty or null.
#   Exits 1 if the file exists but is not valid YAML / not a mapping -- a
#   deliberate fail-fast that stops both the PR check and the deploy.
# shellcheck disable=SC2034  # WB_SUBDOMAIN is this function's output, read by callers
parse_workbench_subdomain() {
  WB_SUBDOMAIN=""
  [ -s .workbench.yml ] || return 0
  local roottag
  if ! roottag=$(yq -r 'tag' .workbench.yml 2>/dev/null); then
    echo "::error file=.workbench.yml::.workbench.yml is not valid YAML"
    exit 1
  fi
  case "$roottag" in
    '!!map') WB_SUBDOMAIN=$(yq -r '.subdomain // ""' .workbench.yml) ;;
    '!!null') WB_SUBDOMAIN="" ;;
    *)
      echo "::error file=.workbench.yml::.workbench.yml must be a YAML mapping (got ${roottag})"
      exit 1
      ;;
  esac
}

# validate_subdomain <value>
#   Exits 1 unless the value is a valid workbench subdomain: an RFC-1123 DNS
#   label (lowercase a-z / 0-9 / hyphen, no leading or trailing hyphen, no
#   dots, 1-63 chars) and not a reserved name.
validate_subdomain() {
  local sub="$1"
  if ! printf '%s' "$sub" | grep -Eq '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'; then
    echo "::error file=.workbench.yml::Invalid subdomain '${sub}' -- must be lowercase a-z, 0-9 and hyphens, no leading/trailing hyphen, no dots, max 63 chars"
    exit 1
  fi
  case "$sub" in
    www | api | auth | admin | main | amplify-*)
      echo "::error file=.workbench.yml::Subdomain '${sub}' is reserved -- choose a different name"
      exit 1
      ;;
  esac
}
