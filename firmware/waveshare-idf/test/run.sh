#!/bin/sh
# Builds and runs the host tests for the prototype's plain-C modules (main/remote.c, main/serial_link.c) with the
# build machine's C compiler. No ESP-IDF needed.
#
#   firmware/waveshare-idf/test/run.sh
#   CC=clang EXTRA_CFLAGS="-fsanitize=address,undefined -fno-sanitize-recover=all" firmware/waveshare-idf/test/run.sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
main="$here/../main"
out="${OUT:-$here/../build-host-tests}"
cc="${CC:-cc}"
cflags="-std=c11 -Wall -Wextra -Wshadow -Werror -O1 -g ${EXTRA_CFLAGS:-}"

mkdir -p "$out"
# shellcheck disable=SC2086  # cflags is a list of flags
"$cc" $cflags -I "$main" -o "$out/test_remote" "$here/test_remote.c" "$main/remote.c"
# shellcheck disable=SC2086
"$cc" $cflags -I "$main" -o "$out/test_serial_link" "$here/test_serial_link.c" "$main/serial_link.c"

# The code under test logs with printf; keep that in a log and show only the results. Failed checks go to stderr.
status=0
for t in test_remote test_serial_link; do
    "$out/$t" > "$out/$t.log" || status=1
    tail -n 1 "$out/$t.log"
done
exit "$status"
