import { access, lstat, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SrtSocketEndpoint } from './runner.js';

/** Build the relay in the host-owned control directory outside the writable checkout. */
export async function createSocketRelay({ socketPath, port }: SrtSocketEndpoint, applyPath: string, controlDirectory: string) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(port) || port < 1024 || port > 65535 ||
      !/^\/[A-Za-z0-9_./-]+$/.test(socketPath) || await realpath(socketPath) !== socketPath) {
    throw new Error('Invalid native socket endpoint');
  }
  // The pinned sandbox runtime owns both listeners in every Linux network namespace.
  if (port === 1080 || port === 3128) throw new Error(`Port ${port} is reserved for a sandbox proxy`);
  const socket = await lstat(socketPath);
  const parent = await lstat(dirname(socketPath));
  const uid = process.getuid!();
  if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o777) !== 0o600 ||
      !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) !== 0) {
    throw new Error('Native socket endpoint requires a private host-owned socket and directory');
  }
  await access('/usr/bin/socat');
  const relay = join(controlDirectory, 'apply-relay');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  // Match the kernel's listening inode to this socat process. Probing the port
  // with a connection would open the host database or consume a bridge request.
  const waitForRelay = `wait_for_relay() {
  attempts=0
  while kill -0 "$1" 2>/dev/null && [ "$attempts" -lt 100 ]; do
    while read -r slot address peer state queues timers retries uid timeout inode rest; do
      [ "$address" = "$2" ] && [ "$state" = 0A ] || continue
      for fd in /proc/"$1"/fd/*; do
        if [ "$(/usr/bin/readlink "$fd")" = "socket:[$inode]" ]; then return 0; fi
      done
    done < /proc/net/tcp
    attempts=$((attempts + 1))
    /bin/sleep 0.02 || break
  done
  printf 'Shell relay failed to listen on 127.0.0.1:%s.\\n' "$3" >&2
  kill -KILL "$1" 2>/dev/null
  wait "$1" 2>/dev/null
  exit 125
}`;
  const address = '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');
  await writeFile(relay, [
    '#!/bin/sh', waitForRelay,
    '/usr/bin/socat TCP4-LISTEN:' + port + ',bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:' + quote(socketPath) + ' </dev/null >/dev/null 2>&1 3>&- &',
    `wait_for_relay "$!" ${address} ${port}`,
    'exec ' + quote(applyPath) + ' "$@"', '',
  ].join('\n'), { mode: 0o500, flag: 'wx' });
  return relay;
}
