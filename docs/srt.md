# Native shells with SRT

`artipod run --runtime srt` starts the host's Bash under Anthropic Sandbox Runtime. Bash starts in the pod workspace. Use relative paths to reach pod files. The host supplies executables such as Python, and the input OCI image supplies workspace files. The browser, server exec API, and default CLI shell continue to use `just-bash`.

## Run a report

Given a folder containing `count_rows.py` and `data.csv`, import it into your local OCI store, then run it by ref. Choose storage appropriate for the original files and the import store. The import command and its store have their own storage policy.

```sh
artipod import ./report reports:latest
artipod run --rm --runtime srt reports:latest -c 'python3 count_rows.py data.csv'
artipod run -it --runtime srt reports:latest
```

The second invocation discards its workspace after exit. The third prints a pod ID and keeps files in the pods directory. Resume it with `artipod run -it --runtime srt <pod-id>`. Use `--pods` to choose the protected parent for kept pods. A new empty pod with no changes is discarded.

To work directly in an existing protected directory, use `artipod run -it --runtime srt --dir ./report`. A host editor can change the same files while the session runs. The CLI checks the existing tree before granting access. Use a dedicated directory without nested mounts, special files, external hardlinks, or linked Artipod metadata. Only the existing directory or one OCI ref can be selected for a session. Import folders into a ref before using them with SRT.

Keep the workspace and scratch directory separate from the Artipod, Node.js and system runtime installations. The CLI checks for overlap before granting write access. For example, if you install Artipod in a project, pass its `./report` data directory as the workspace. Choose a directory whose contents the host treats as pod data. Host programs you run later can execute any scripts or configuration you choose to load from that directory.

Native shell commands return their exit codes. The Artipod verbs available inside `just-bash` belong to that interpreter. Use the host CLI for pod management and the native workspace checkpoint API for capture and restore. See [workspace checkpoints](../CHECKPOINTS.md).

In an interactive session, Ctrl+C interrupts the foreground command and returns to Bash. On macOS, Bash uses basic terminal line input and disables the `fg` and `bg` job-control commands. Linux uses `/usr/bin/script` from util-linux for the interactive terminal.

## Linux agent tools over a virtual pod

A Node host can run the agent's Bash tool with SRT and keep the file tools on the same virtual filesystem. Pass a sandbox rooted at the authorized workspace and an existing protected directory owned by the host or root. The following example assumes `pod` has opened its synchronized basis at `/project`.

```js
import { createNativePodShell } from '@artipod/core/native';
import { createSandboxTools } from '@artipod/core/agent';

const shell = createNativePodShell(pod.createSandbox({ confineTo: '/project' }), {
  root: '/srv/pods',
});
try {
  const tools = createSandboxTools(shell);
  const result = await tools.get('bash').execute({ command: 'python3 count_rows.py data.csv' });
  await pod.pushBasis();
  console.log(result.content);
} finally {
  shell.dispose();
}
```

Each `shell.exec(command, { signal })` starts Bash in a fresh private checkout of the supplied virtual root. It returns `{ stdout, stderr, exitCode }` after applying regular-file and directory changes to the virtual filesystem. A nonzero shell exit still imports completed writes. Startup failures, cancellation and timeouts throw. The host owns access decisions, serializes other writers, and pushes its project ref after reconciliation. If a virtual filesystem write or cleanup fails, discard the uncommitted overlay before accepting more work.

The defaults are 30 seconds per command, 4,096 entries, 64 MiB of file data, and 32 KiB of captured output per stream. Hosts can set `timeoutMs`, `maxEntries`, and `maxBytes`. Use a short protected root path to leave room for SRT's Unix sockets. The host filesystem quota also bounds scratch and command output files while Bash is running. Links and special files produce a tool error. Commands start at the checkout root with fresh shell state. This API supports Linux because the PID namespace retires native descendants before reconciliation. Losing the parent process or worker thread cancels the command and retires its checkout.

A Linux embedder can pass `endpoint: { socketPath, port }` alongside `root` when creating a shell for an authorized invocation. Programs in that command's network namespace can connect to `127.0.0.1:port`. The relay forwards to the supplied host Unix socket and requires `/usr/bin/socat`. Choose a port from 1024 to 65535, excluding 1080 and 3128, which the sandbox uses for its own proxies. A command starts only after its relay is listening. Use a canonical socket path, a host-owned private directory and socket mode 0600. The embedder scopes and closes the service, cancels the command on revocation, and checks authorization before persisting results. Create the ordinary shell without an endpoint.

## Host requirements

Use Node.js 22.12 or later. Install the CLI and its optional native runtime in the same project, then use `npx artipod` to select that installation.

```sh
npm install artipod @anthropic-ai/sandbox-runtime@0.0.83
```

The SDK is an optional peer. Default installations only acquire it when requested. SDK 0.0.83 depends on Zod 3, which has a high-severity advisory for processing oversized constrained collections. Artipod constructs a fixed-size policy in its trusted supervisor. Pod files and shell commands are not parsed as SDK policies, and this integration doesn't enable a decider service. SRT-enabled installations will still report the advisory. [Zod advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) · [Upstream SDK fix](https://github.com/anthropics/sandbox-runtime/pull/832)

| Host | Native confinement | Eligible workspace storage |
| --- | --- | --- |
| macOS | System `sandbox-exec` and Xcode Command Line Tools for the demonstrated Python workflow | A verified encrypted APFS volume, including FileVault. Temporary sessions use a private AES-256 encrypted sparse image created by `hdiutil`. |
| Linux x64 or arm64 | `bubblewrap`, `socat`, `ripgrep`, usable user/PID/mount/network namespaces, and the SDK's bundled seccomp helper | A verified ramfs, a tmpfs mounted with `noswap`, or an ext4 volume directly on an AES dm-crypt mapping with an internal journal or no journal. Direct dm-crypt verification requires access to `dmsetup` and `tune2fs`. |

On Linux, `--rm` uses `/dev/shm` by default. If `/dev/shm` allows swapping, set `ARTIPOD_SRT_TMPDIR` to an eligible directory for temporary workspaces and scratch space. On Linux hosts with an ordinary unencrypted home, use `--rm` or set `--pods` to a protected directory. Linux containers must permit the namespaces that SRT uses.

## Storage and process lifetime

Artipod verifies the backing filesystem before writing image layers, extracted files, or shell scratch data. It materializes the merged OCI view as an ordinary writable file tree on that backing. Work in the tree leaves the source OCI ref intact. A registry pull made for SRT uses a private protected cache for the session. The CLI reads existing refs from the shared OCI store.

Native image loading supports regular files, directories, symbolic links and hardlinks. If a layer contains a device, FIFO or other unsupported entry, Artipod reports the entry and stops before creating the workspace files.

Storage protection comes from the host filesystem or encrypted image. Authorized host processes can see unlocked workspace files. Managed ZenFS records and broker key leases follow the separate Artipod storage API. Terminal output, preexisting input files, and exports follow the storage policy of their destinations.

The shell receives a restricted environment and can read approved system runtime paths. Workspace and scratch paths are writable. The policy denies network destinations and access to the pod's administrative metadata. Artipod closes the SRT session on exit and signals its process group. Linux also isolates descendants in a PID namespace. On macOS, a process that detaches into another session can outlive Bash. An ephemeral encrypted image is forcibly detached on normal cleanup. A kept workspace remains mounted and such a process can retain its sandboxed access. Use the macOS backend for supervised local jobs with that lifecycle in mind.

A hard termination can leave an unlocked temporary image mounted on macOS. Its backing file remains encrypted. Find the session's private image with `hdiutil info`, then eject its specific mount after checking that the session has ended.
