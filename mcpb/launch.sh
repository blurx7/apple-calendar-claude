#!/bin/sh
# Archives made on Windows lose the permission to run, so it is restored here.
dir=$(cd "$(dirname "$0")" && pwd) || exit 1
if [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" != "1" ]; then
  echo "Apple Calendar plugin: Macs with an Intel processor are not supported yet." >&2
  exit 1
fi
server="$dir/server-darwin-arm64"
[ -x "$server" ] || chmod +x "$server" || exit 1
exec "$server"
