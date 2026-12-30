#!/bin/sh
# Builds the programs to hand out, with their checksums, into dist/. The same source and Go version always give the same files.
set -eu
cd "$(dirname "$0")"
version=$(cat VERSION)
rm -rf dist && mkdir dist
export CGO_ENABLED=0 GOARCH=amd64
GOOS=windows go build -trimpath -buildvcs=false -ldflags "-s -w -X main.version=$version" -o dist/itops-agent.exe .
GOOS=linux go build -trimpath -buildvcs=false -ldflags "-s -w -X main.version=$version" -o dist/itops-agent .
cd dist && sha256sum itops-agent.exe itops-agent > SHA256SUMS.txt && cat SHA256SUMS.txt
