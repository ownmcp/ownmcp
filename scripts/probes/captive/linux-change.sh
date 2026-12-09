#!/usr/bin/env bash
set -euo pipefail
ip -n cl link set c0 down
ip -n cl addr add 10.77.2.2/24 dev c1
ip -n cl link set c1 up
ip -n cl route replace default via 10.77.2.1 dev c1
