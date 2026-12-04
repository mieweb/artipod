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
