#!/usr/bin/env bash
# Prints the build version: X.Y.Z for a vX.Y.Z release tag, otherwise the development version.
set -euo pipefail
if [[ "${GITHUB_REF_TYPE:-}" != tag ]]; then
  echo "0.0.0-dev"
  exit 0
fi
version="${GITHUB_REF_NAME#v}"
if [[ "$GITHUB_REF_NAME" != v* || ! "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ || "$version" == 0.0.0 ]]; then
  echo "Release tags must be vX.Y.Z with a nonzero stable version, not ${GITHUB_REF_NAME}." >&2
  exit 1
fi
echo "$version"
