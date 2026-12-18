// Run against the built package on a host with the SRT prerequisites.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import test from 'node:test';
import { createProtectedVolume } from '../dist/native/volume.js';

const runnerUrl = new URL('../dist/native/runner.js', import.meta.url).href;
const exec = promisify(execFile);
const runProgram = `
  const [moduleUrl, workspace, scratch, command] = process.argv.slice(1);
  const { runSrtShell } = await import(moduleUrl);
  process.exitCode = await runSrtShell(workspace, command, {
    scratchDirectory: scratch, onStarted: () => process.stderr.write('SRT started\\n'),
  });
`;

function run(workspace, scratch, command, input = '') {
  const args = ['--input-type=module', '-e', runProgram, runnerUrl, workspace, scratch];
  if (command !== undefined) args.push(command);
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ARTIPOD_SRT_TEST_SECRET: 'host-only' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end(input);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

test('native SRT commands run Python, confine writes and preserve shell status', { timeout: 60_000 }, async () => {
  const volume = await createProtectedVolume();
  try {
    const workspace = join(volume.root, 'work');
    const scratch = join(volume.root, 'scratch');
    const outside = join(volume.root, 'outside.txt');
    await mkdir(workspace);
    await mkdir(scratch);
    await mkdir(join(workspace, '.artipod'));
    await writeFile(join(workspace, '.artipod', 'metadata'), 'private');
    await writeFile(outside, 'outside');
    await symlink(outside, join(workspace, 'outside-link'));
    await writeFile(join(workspace, 'rows.csv'), 'name,note\nAlice,"two\nlines"\nBob,one\n');
    await writeFile(join(workspace, 'count.py'), [
      'import csv, os, pathlib, tempfile',
      'assert "ARTIPOD_SRT_TEST_SECRET" not in os.environ',
      'assert tempfile.gettempdir() == os.environ["TMPDIR"] == os.environ["HOME"]',
      'assert pathlib.Path(os.environ["TMPDIR"]).parent.parent == pathlib.Path.cwd().parent / "scratch"',
      'with tempfile.TemporaryFile() as tmp: tmp.write(b"scratch")',
      'with open("rows.csv", newline="") as stream: n = len(list(csv.DictReader(stream)))',
      'pathlib.Path("count.txt").write_text(str(n))',
      'print(n)',
    ].join('\n'));
    const result = await run(workspace, scratch, 'python3 -I -B count.py');
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /SRT started/);
    assert.equal(result.stdout.trim(), '2');
    assert.equal(await readFile(join(workspace, 'count.txt'), 'utf8'), '2');

    const listener = createServer(socket => socket.end());
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    try {
      const port = listener.address().port;
      const denied = await run(workspace, scratch, [
        'if cat outside-link; then exit 81; fi',
        // Linux can create the same name in a private, masked filesystem.
        // The host-side assertions below check what the protected files contain.
        'echo modified > outside-link || :',
        'if cat .artipod/metadata; then exit 83; fi',
        'echo modified > .artipod/metadata || :',
        `if python3 -I -B -c 'import socket; socket.create_connection(("127.0.0.1", ${port}), timeout=2)'; then exit 85; fi`,
        'exit 7',
      ].join('\n'));
      assert.equal(denied.code, 7, denied.stderr);
      assert.equal(await readFile(outside, 'utf8'), 'outside');
      assert.equal(await readFile(join(workspace, '.artipod', 'metadata'), 'utf8'), 'private');
    } finally {
      listener.close();
    }

    const piped = await run(workspace, scratch, undefined, 'cat count.txt\nexit 9\n');
    assert.equal(piped.code, 9, piped.stderr);
    assert.equal(piped.stdout, '2');

    // A real controlling terminal delivers Ctrl+C to Artipod while native
    // Bash may place its active job in another process group.
    const terminalProbe = String.raw`
import os, pathlib, pty, re, select, signal, sys, time
work = pathlib.Path(sys.argv[-2])
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
def wait_for_prompt():
    output = b''
    deadline = time.monotonic() + 10
    while not re.search(rb'bash-[^ \r\n]+[#$] ', output):
        if time.monotonic() > deadline: raise RuntimeError('Bash prompt missing: ' + repr(output))
        if select.select([fd], [], [], .1)[0]: output += os.read(fd, 4096)
try:
    wait_for_prompt()
    os.write(fd, b'sleep 60 & bg=$!\n')
    wait_for_prompt()
    os.write(fd, b"python3 -c 'import pathlib,time; pathlib.Path(\"running\").touch(); time.sleep(60)'\n")
    deadline = time.monotonic() + 10
    while not (work / 'running').exists():
        if time.monotonic() > deadline: raise RuntimeError('interactive Bash did not start job')
        time.sleep(.02)
    os.write(fd, b'\x03')
    wait_for_prompt()
    os.write(fd, b'kill -0 "$bg" && echo yes > continued; kill "$bg"\nexit 23\n')
    while True:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            assert os.waitstatus_to_exitcode(status) == 23, status
            break
        if time.monotonic() > deadline: raise RuntimeError('Ctrl+C did not interrupt the job')
        if select.select([fd], [], [], .05)[0]:
            try: os.read(fd, 4096)
            except OSError: pass
finally:
    os.close(fd)
    try: os.kill(pid, signal.SIGTERM)
    except ProcessLookupError: pass
`;
    await exec('python3', ['-c', terminalProbe, process.execPath, '--input-type=module', '-e',
      runProgram, runnerUrl, workspace, scratch], { timeout: 20_000 });
    assert.equal(await readFile(join(workspace, 'continued'), 'utf8'), 'yes\n');
  } finally {
    await volume.close();
  }
});
