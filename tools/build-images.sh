#!/bin/sh
# Build every images/<name>/Dockerfile into <output>/<name>.erofs and .snap
#   sh tools/build-images.sh <output>
set -eu
cd "$(dirname "$0")/.."
out=${1:?output directory is required}
for file in images/*/Dockerfile; do
  dir=${file%/Dockerfile}; name=${dir##*/}
  echo "::group::$name"
  docker build --platform linux/arm64 -t "uksnap/$name" -f "$file" .
  node tools/build-image.mjs "uksnap/$name" "$out/$name" "$dir"
  echo "::endgroup::"
done
