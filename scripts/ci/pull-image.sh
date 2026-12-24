#!/usr/bin/env bash
# Pulls an image from the first registry that hands it out, and prints the
# reference to run. Every public registry refuses shared runners now and then
# (Docker Hub with 429, Amazon's public ECR with "Data limit exceeded"), and
# with a single source each such answer failed the job and put a finished pull
# request out of the merge queue. The digest names the same image in all of
# them, so where it came from never matters.
#
# A registry that neither answers nor refuses gets two minutes, about four
# times what the largest image here takes, before the next one is asked.
#
# Usage: scripts/ci/pull-image.sh <sha256:digest> <repository>...
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "pull-image: a digest and at least one repository are needed" >&2
  exit 1
fi

digest=$1
shift

for round in 1 2 3; do
  if [ "$round" -gt 1 ]; then sleep "${PULL_IMAGE_PAUSE:-10}"; fi
  for repository in "$@"; do
    if timeout 120 docker pull --quiet "$repository@$digest" >&2; then
      echo "$repository@$digest"
      exit 0
    fi
    echo "pull-image: no image from $repository (round $round)" >&2
  done
done

echo "pull-image: no registry handed out $digest" >&2
exit 1
