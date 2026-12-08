#!/bin/sh
set -eu
swiftc -O "$(dirname "$0")/keychain.swift" -o "$(dirname "$0")/../ops-keychain"
