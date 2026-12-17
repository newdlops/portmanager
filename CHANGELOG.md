# Changelog

All notable changes to Port Manager are documented in this file.

## Unreleased

## 0.0.8280

- Drop Compose services that were deleted from the compose files after attach. The attach state kept the original service list, so the generated override still defined the deleted service, and Compose rejected the whole merged project (`service "…" has neither an image nor a build context specified`). Every compose command through the terminal shim failed, including for services that still existed, and tools that read `docker compose config` misread the result (for example as a database on an anonymous volume). Each refresh now compares the persisted services with the `services:` keys in the compose files; when one is missing and `docker compose config --services` no longer lists it either, its ports, container mappings and cloned-volume rows are removed and the override is rewritten. Profile services, files with a top-level `include:` and unreadable files are left alone. Cloned Docker volumes of the removed service are kept, not deleted.

## 0.0.8279

- Restore browser aliases after a macOS restart without waiting for a click. macOS removes Port Manager's lo0 aliases at every restart while `/etc/hosts` and `/etc/resolver` survive, so `https://<network>:<port>` still resolved but its connection timed out until someone found the repair action. When VS Code starts, the owner window now rereads lo0, `/etc/hosts`, `/etc/resolver` and the dev TLS material, and opens the macOS administrator prompt directly when state an earlier approval created is gone. It opens at most once per drift per boot (the attempt is recorded before the prompt appears), never on a Mac that never completed the setup, and never on a failed lo0 probe. Cancelling or ignoring it shows a warning with `Repair Local DNS` instead of reopening it on every window reload.
- Stop showing the "one-time macOS DNS and dev TLS setup" notification on every launch of a healthy Mac. It was decided from an empty lo0 cache and a pending Keychain check, which read as every alias missing. The offer now waits for fresh lo0 and Keychain results, appears only in the owner window after the startup repair settled, and names the layer that failed (aliases removed at restart, missing hosts or resolver rows, or TLS).
- Name a restart in the administrator prompt as one clause ("macOS removed 18 loopback aliases from lo0, as it does at every restart") instead of listing three addresses and "15 more changes".
- Make `/etc/resolver` files readable after every Local DNS setup. Files that older versions wrote with mode 640 kept that mode when rewritten, so the drift check, which runs as the user, kept reporting them missing.

## 0.0.8278

- Stop guessing which network a localhost connection means when its source process belongs to no logical network (a browser, a database GUI, an unattached terminal). The gateway used to pick a network per port: the router-owning window's network, then the first network with a live backend, then registry order. One client could therefore reach one network's database and another network's web port, and the target changed when containers started or another window took over the router. Such connections now reach a host-global listener first, then one explicit host default network, and are refused otherwise. Clients that belong to a network are routed exactly as before.
- Add the machine-scoped `portManager.hostDefaultNetwork` setting and the `Select Host Default Network` command (palette, network context menu, and a `Localhost Default` row under System > Browser access & DNS). With one network it is the host default automatically; with several, the connections are refused until one is selected, and the owner window explains the first refusal once. `none` keeps host localhost closed. The macOS host-local pf redirect follows the same network. To reach any other network from outside it, use `<network>.pm:<port>`.
- Declare the `onCommand` activation event for `Remove Broken Container`, matching every other command.
- Fix Compose clone attach failing with `cp: can't stat '…/fsmonitor--daemon.ipc': No such file or directory` when a copied bind mount contains host Unix sockets. Docker Desktop file sharing lists such sockets but cannot resolve them, and BusyBox `cp -a` exits non-zero for them after copying everything else. The volume copy now skips source entries that still cannot be resolved on a second look (also covering files removed from a live bind during the copy), records them in the dev-log, and keeps failing on every other copy error.
- Remove the clone volumes of a failed Compose attach. A volume copy that failed midway left the volumes it had already created behind, so every retry leaked another set of `pm-…` volumes.

## 0.0.8277

- Keep Compose services discoverable when the runtime has a container with lost metadata. Docker Desktop fails `container ls -a --format '{{json .}}'` for the whole listing when one container reports `rw layer snapshot not found`, which left the Services section empty. Discovery now re-lists without such containers and reports them separately.
- Show those broken containers at the top of the Services section with an error icon and a `N broken` count, and add `Remove Broken Container` (inline, context menu and palette) plus `Remove All Broken Containers`. Removal asks for confirmation, runs `container rm -f`, and only accepts ids from the latest broken list so a healthy container cannot be removed through this path.

## 0.0.8276

- Recover authoritative routing once per daemon PID and start time, including when DNS/event reconnection precedes the first route snapshot. Reject late recovery completions from an older incarnation and retry failed scans without adding warm-pass scans.
- Bound background listener-scan deferral under continuous control traffic with a monotonic deadline while preserving asynchronous scans and the normal five-minute warm cadence. Keep existing logical/browser listeners, gateway claims and routing targets during incomplete recovery while opening newly discovered endpoints independently of DNS publication.
- Share explicit Stop intent across extension windows and reloads. Automatic startup, DNS retries and repairs respect it; explicit Start/Restart clears only observed stops, so an older pending restart cannot erase a later Stop. Replacement shutdown does not persist a user suspension that could block retry after failure or host exit.
- Discard a draining event connection and its cached metadata before explicitly starting after another window's Stop. Wait for the previous daemon to exit before clearing the observed suspension, so Start cannot report the old PID while the accept socket has already closed.

## 0.0.8275

- Add commands and network context actions to open environment overrides, dotenv substitutes and readable settings folders. Show preserved inactive legacy paths during attach, with an active-settings action; repeat the warning after legacy edits without overwriting either copy. Retain discovery across network rename and disambiguate duplicate network/workspace names. Document and test the real hardened-uv `UV_ENV_FILE` precedence and the `environment.env` override.

## 0.0.8274

- Recover routing once when a new extension host reconnects to an already-running daemon, including when an early DNS push has connected before the first route snapshot arrives. Refresh listeners and publish route files without changing stable loopback addresses; failed initial recovery retries automatically. Reuse successful transition or explicit repair work and keep subsequent background passes free of extra full scans.

## 0.0.8273

- Keep native route-cache hits within the document expiry and monotonic lifetime, observe same-size/same-mtime atomic replacements, and let new listener routes supersede provisional sender reservations. Indexed warm point lookups avoid full-array copies and retained cache memory stays within 16MiB. A long-lived preloaded-client test verifies expiry, backend replacement, foreign-network rejection, and usable existing TCP/HTTP/SSE streams during DNS publication and a test-daemon restart.
- Index native DNS snapshots while preserving first-duplicate precedence, input-order persistence, authority fences, the 4,096-record limit, and one-second answer TTL. Fence DNS acknowledgements by PID plus start time, coalesce identical in-flight publications, republish after responder failure or daemon replacement, and respect an explicitly stopped daemon.
- Measured on macOS arm64: 2,000 warm lookups over 2,048 routes improved from 146.978ms to 45.942ms median across five alternating runs. At 4,096 DNS rows, uniform lookup CPU time improved from 6,107.6ns to 109.0ns; the first-row best case regressed from 2.3ns to 105.5ns. These microbenchmarks exclude network/UDP latency and do not establish a universal application speedup.

## 0.0.8272

- Store local network settings in readable network-name folders such as `.portmanager/namespaces/rtcc/` and `.portmanager/namespaces/알파 개발/`, with numeric suffixes for duplicate names. Move existing opaque ID folders on the next attach without replacing saved settings, and preserve ownership across network renames. Native readers and guarded terminal policies use the same named folders. Restart existing workloads after migration to rebuild cached paths.

## 0.0.8271

- Keep servers started by a hardened `uv` (the official installer build, which drops `DYLD_INSERT_LIBRARIES`) on the logical network. For `uv run <command>`, `uv run -m <module>` and `uv run <script>.py` the uv shim runs the command through the native hook's `sh -c` preload repair, so Django/Celery/uvicorn bind the network loopback again instead of the real `127.0.0.1`. Other forms (PEP 723 scripts, `--script`, unknown options) keep uv's handling and print a one-line notice; `uvx`/`uv tool run` are unchanged.
- Fix Docker/Podman container routing rewriting arguments that do not name containers. `docker exec -u rabbitmq <id> rabbitmqctl …` no longer turns the user and the in-container command into the clone container name: the native shim and the shell wrapper map only container positions per command (first positional for `exec`/`logs`/…, every positional for `rm`/`stop`/…, `CONTAINER:PATH` for `cp`) and skip option values. Short-hash prefix matching now requires both sides to be container ids, so names stored in id columns no longer match longer words (`rabbitmqctl`). The native shim also skips every stamped Port Manager shim directory when resolving the real runtime instead of running another extension generation's shim.

## 0.0.8270

- Restore cooperative native daemon recovery for host-shell servers so existing listeners regain their network routes and browser HTTPS entrypoints after daemon replacement.
- Let UI commands proceed once their window holds the control owner lease, while unrelated Docker/Compose startup continues in the background.

## 0.0.8269

- Restore the original macOS host shell and cooperative PM hook for `pm`, terminal attachment, and new VS Code terminals. Remove the forced protected terminal profile and restore the previous default profile. Keep existing menus and terminal titles without replacing the shell or restricting Docker's host socket.
- Preserve the user's package stores, caches, temporary directories, and virtual-environment executable paths. Bypass file mirrors for module/runtime directories and remove subprocesses from package-command PATH lookup to reduce startup and module-read overhead.

## 0.0.8268

- Fix guarded `uv`/`pnpm` commands selecting unreadable host Port Manager shims from inherited PATH. Skip every marked PM shim generation, retain broker routing during dependency installs, provide per-network XDG state and temporary directories, and allow public OS information and native TLS certificate verification. Validate real `uv sync` and `pnpm install` downloads in an isolated temporary project.

## 0.0.8267

- Hand terminal foreground control from the guarded shell to its existing supervisor's host menu and back. Fix real TTY menus failing with `setRawMode EIO` or `read EIO`, and preserve Enter/Ctrl+C cancellation, shell job control, and scope isolation without starting another native helper.

## 0.0.8266

- Restore the terminal `pm` network selector, help, status, version, doctor and route commands inside guarded shells, and restore the `Port Manager: <network>` terminal title.
- Keep the current shell on menu cancellation or failed replacement. Host-side keyboard input or a VS Code profile's Quick Pick selects scope; workload menu markers never carry controller authority. Preserve the terminal startup timeout and guarded profile fixes.

## 0.0.8265

- Restore Start, Restart, and Stop Daemon actions beside status in System → Health after the former Actions section was removed. Start remains available from worker windows without taking ownership.

## 0.0.8264

- Migrate complete older PM profile blocks to guarded source lines so an existing install does not reopen protected host startup files from a network shell.

## 0.0.8263

- Start guarded terminals from the approved broker route snapshot without blocking on forced legacy Compose recovery or Docker discovery.
- Let Start Daemon connect from any window without waiting for the control-plane owner's full startup recovery. Restart and stop still require ownership.

## 0.0.8262

- Preserve the original shell when `pm <name>` fails or its guarded child exits, bound external terminal preparation to 30 seconds, and report premature controller disconnects. Explicit terminal working directories are shared even when the controller window belongs to another project.
- Bootstrap guarded shells without reopening protected host PM profiles. Provide local `pm current` and `pm detach` commands; network changes use the original prompt or trusted VS Code UI.
- Keep the process owner alive when a command cannot spawn, including a missing working directory, and preserve the original launch error.
- Prevent delayed startup failures and canceled terminal switches from closing a replacement shell. Terminal disposal now waits for socket closure before returning its resource budget.
- Retry macOS launcher verification after transient resource, executable, or artifact failures instead of retaining a rejected verification promise until the window reloads.
- Keep guarded macOS terminal ownership across SDK handoff, verify descendant cleanup before releasing a launch, and use authenticated scopes for routing and recovery.
- Store network environment and file substitutions under stable network IDs, preserve ambiguous legacy files, and reject unsafe mirror symlinks and incomplete copy-up.
- Keep native TCP forwarding and route publication responsive under backpressure while preserving current authenticated routes and immediately revoking changed authority.
- Include both Apple Silicon hook ABIs for system children that permit preload injection, and attempt compact daemon replies immediately without blocking or extending output deadlines during large connection bursts.
- Exclude macOS-only guarded helpers from Linux packages and reject leftover native artifacts from a different target before packaging.

- Fix Chromium (Playwright, headless screenshots) never loading a page from a network-scoped terminal. The interface isolation left other networks' `lo0` aliases in the `getifaddrs` list with a NULL `ifa_addr`; Chromium's network service dereferenced it and crashed in a restart loop ("Network service crashed or was terminated, restarting"), so navigation timed out. Hidden aliases are now unlinked from the list instead. The head entry is kept so `freeifaddrs` stays correct, and a network-scoped process still sees only `127.0.0.1` and its own alias. The getifaddrs isolation tests also no longer inherit the developer shell's Port Manager state, which made them fail when run from a pm-integrated terminal.
- Stop asking for the administrator password when an older browser alias stops routing but its loopback address never changed. The decision to run the privileged DNS setup used cached diagnostics: an lo0 alias cache that read as empty right after invalidation (or after one slow `ifconfig`), and a 30-second Keychain trust cache that lapsed to `checking`. Both made every alias look unconfigured, and a failed resolver check also fell straight through to the privileged script. Setup now escalates only on fresh evidence that root-owned state drifted from the alias → loopback mapping: a new or renamed alias, an `/etc/hosts` row still pointing at a previous address, a missing `/etc/resolver` entry, a confirmed-absent lo0 alias (for example after a reboot), or missing, expired, or non-covering TLS material. Otherwise Port Manager re-pushes the daemon DNS table and retries the browser proxies without an administrator prompt. It re-registers login-keychain trust, which shows its own macOS dialog, only when `security verify-cert` actually rejects the leaf. A trust check that timed out or could not launch now reads as `checking` instead of `untrusted`. **Repair Local DNS** follows the same rule. If the promptless repair still fails, it offers an explicit **Reapply with Administrator Privileges** button instead of prompting. The per-alias repair no longer reissues the certificate for trust-only problems. The prompt now names what drifted, and each decision is written to the dev log as `ts-browser-dns`.
- Simplify the sidebar. Logical networks now sit at the root with a text state (`This window`, `Active`, `Idle`, `Stopped`, `Error`) and expand straight into their routed ports and connections, instead of five nested Routes/Connections/Port mappings/Connect actions/Manage actions groups. The Overview section is gone; routes whose network was removed show as `Unknown network` warning rows. Network commands moved from action rows to the hover buttons and a grouped right-click menu that stays available in non-owner windows. Port rows read `logical → transport`, healthy states stay implicit, the activity-bar icon shows a badge while anything is in an error state, and selecting the VS Code terminals row no longer detaches it. `Create Logical Network` moved to the view toolbar's overflow menu, and command titles drop the duplicated "Port Manager:" prefix that the Command Palette already adds.
- Add `Open Network Terminal` to every Logical Network. It opens a new VS Code integrated terminal, automatically sources that network's generated routing script, and leaves the window-wide terminal default unchanged.
- Add a guided `Create Isolated Worktree` transaction that creates or reuses a Git worktree, provisions its dedicated Logical Network, automatically copies current-worktree Compose projects in non-destructive copy mode, rebases repository-owned bind mounts into the new checkout, verifies DNS/TLS, and finishes terminal attachment in the newly opened VS Code window. Partial handoff state remains retryable without duplicating resources.
- Add a worktree-first `Initialize This Worktree` path that creates or reuses one default logical network, installs the `pm` shell integration, applies the network to the VS Code window, completes DNS/TLS setup, verifies runtime readiness, and opens a ready terminal. Partial initialization state is retained so retries do not leak duplicate networks.
- Treat clean-machine support as a release requirement: target-specific VSIX packaging now fails when native compilation is unavailable, verifies every artifact's architecture/signature/macOS deployment target, rejects Rosetta-masked CPU mismatches, and preloads the packaged hook through the OS loader instead of trusting executable bits.
- Verify browser TLS against the actual macOS Keychain and surface trust separately from DNS. Fresh-machine setup now repairs missing/unreadable TLS material, resolves the owning user/home/login shell without relying on GUI environment variables, verifies signed-leaf hostname coverage and real macOS `getaddrinfo` answers, keeps failed setup retryable, and refuses to report success while the DNS responder or alias verification is incomplete. Installed shell assets are parsed and sourced to prove `pm` is available before initialization succeeds.
- Fix intermittent Local DNS recovery that still required `Developer: Restart Extension Host`. A DNS table queued at the promise-settlement edge could remain parked with no active drain, and an accepted table whose UDP responder had not rebound yet was treated as complete. The latest-value coordinator now hands settlement-edge work to a new drain, retries same-revision binds with bounded backoff, and lets explicit repair bypass an existing delay; browser proxy reconciliation closes the same lost-wakeup window.

- Move the browser DNS responder (UDP `127.0.0.1:53153`) from the VS Code extension host into the native routing daemon. The in-window responder tied the socket to one window's lifetime while record updates followed the cross-window owner lease, so after an owner handoff (sleep/wake lease expiry, "make this window owner") the socket stayed in a demoted window whose table never updated again — networks created or attached from a new window resolved as NXDOMAIN (`<alias>`/`<alias>.pm`), and the alias data plane split across windows. Every window now pushes the full record set to the daemon over the agent socket (`syncBrowserDns`, signature-deduped), the daemon persists records next to its route tables so answers survive daemon restarts and extension-less periods, and it retries the UDP bind until windows running older extension builds release the port. `daemonStatus` reports `browserDnsRunning`/`browserDnsPort` for the Diagnostics view, and the Node fallback daemon serves the same responder.

- Fixed terminal-launched servers stalling inside `bind()` while the native agent was refreshing listeners. Hook registrations now queue a complete frame without waiting for the response, the agent consumes queued data before peer-close events, and logical route-table publication is kept ahead of expensive UI snapshots.

- Fixed **Stale Routing** recovery after VS Code or the shared daemon restarts while existing terminals and hooked servers remain alive. Repair now restores same-port per-network loopback listeners, scans each PID once, performs one authoritative LISTEN pass before slower Docker reconciliation, restores persisted terminal attachments, and synchronously rewrites missing or corrupt route shards without trusting a failed `lsof` scan.

- Fixed runtime launchers rewriting an already-complete network scope and retaining borrowed `getenv()` pointers across `setenv()`. Long network ids no longer corrupt the hooked runtime boundary or terminate the first server command.

- Fixed managed shell-profile suspension leaving `PORT_MANAGER_RUNTIME_SHIM_READY=0` after VS Code shell integration, which could force slow first-command repair paths and prevent routed server processes from being recognized under their logical ports.

- Bracket PM-managed shell profiles with a builtin-only prelude and deferred activation so inherited preload/runtime shims do not amplify NVM/asdf/pyenv startup work. Existing exact PM installs migrate safely, and `Port Manager: Restore Shell Profiles` removes only PM-owned blocks and legacy source lines.
- Stop freezing the extension host event loop during proxy reconciliation. Reclaiming orphaned native host-proxy helpers ran a synchronous full process-table scan (`execFileSync("ps")`) per browser endpoint on every sync — with dozens of endpoints that blocked the event loop for multiple seconds every ~10s, stalling TCP accepts, TLS handshakes, and the logical port gateway's route resolution (its 5s response timeout then dropped client connections entirely). The scan is now asynchronous, batched into one process-table read per reconciliation, and skipped for endpoints whose sniffing listener is already open, so the steady-state sync spawns nothing.
- Terminate TLS on loopback Host Port Exposures. `https://localhost:<hostPort>` used to raw-forward the browser's ClientHello to the plaintext upstream, which answered with plaintext (`ERR_SSL_PROTOCOL_ERROR` in Chrome) — and Chrome's HTTPS-First upgrade steered even plain `localhost:<port>` entries onto that path. Loopback TCP exposures are now served by the protocol-sniffing listener with the dev certificate (whose SANs already include `localhost` and `127.0.0.1`); plain HTTP and raw client protocols behave as before, and non-loopback exposures keep the raw native forwarder.
- Move the host-local fixed-protocol pf redirect target off the browser alias onto a hidden per-network redirect alias (`127.144–175` band). macOS pf mangles reply packets for every connection to an `rdr` target coordinate, so direct dials to the previous target (the browser alias serving the same port, e.g. `alpha1:15432`) hung forever in SYN_RCVD. A sniffing listener now binds each redirected port on the hidden alias, `127.0.0.1:<fixed port>` keeps working for hookless host clients, and the browser alias becomes directly dialable again. Applying the new anchor asks for administrator privileges once.
- Promote the logical port gateway to the primary client routing path. Port Manager now owns each in-use logical port on `127.0.0.1`/`::1` and forwards every accepted connection to the caller's logical network by identifying the source process, so clients route correctly regardless of how the address and port were passed (environment variables, shell variables, computed values).
- Resolve the connection source natively in the router (client pid, start time, and network id from the process environment) instead of shelling out to `lsof` on the hot path, with a per-client verdict cache.
- Route unidentified (non-network) clients to a network-less passthrough owner on `127.0.0.1`, or refuse the connection when no such owner exists, instead of guessing a route from cwd or a lone unscoped route. **Behavior change:** tooling that relied on the old cwd/unique-route guess (including Docker Desktop loopback traffic dialing back into a network's logical port) now needs an explicit Host Access Binding or exposure.
- Relocate a server started in a non-attached terminal off a gateway-owned port to a high port so it stays reachable through the gateway instead of being shadowed by the gateway listener.
- Add the `portManager.logicalPortGateway` setting (default on) to disable the gateway and fall back to in-process hook routing only.
- Remove shebang/script-content shell parsing from the native hook, the generated PATH shims, and the asdf shim. Preload survival now relies on the PATH runtime shims; a server launched by an absolute-path `#!` interpreter (not `/usr/bin/env`) in an attached terminal is the remaining case that can lose per-network isolation.
- Attribute connections to networks with a native process-membership tracker that follows the attached shell's process subtree without injecting an environment variable, keeping membership after a process daemonizes or reparents to launchd. The router queries it as the primary attribution source ahead of the process-tree/environment fallback.
- Isolate the interface view of a network-scoped process: the hook interposes `getifaddrs` so `os.networkInterfaces()` reports only `127.0.0.1` and the process's own network loopback alias, hiding other networks' host-global `lo0` aliases (e.g. dev servers like vite no longer enumerate every network's loopback).
- Serve every network-alias port through one protocol-sniffing listener instead of classifying ports as web vs raw. Each connection is demultiplexed by its first bytes: a TLS ClientHello is terminated with the dev certificate and proxied as HTTP, a plaintext HTTP request line is proxied as HTTP, and anything else is forwarded as raw TCP. **Fixes `ERR_SSL_PROTOCOL_ERROR`** on Docker Compose (and other containerized) web services, which the previous command-name heuristic misclassified as raw and served plain, so browsers rejected the HTTPS handshake. Databases and other raw protocols on the same alias continue to work over the raw path.

## 0.0.8260

- Keep terminal hook preload paths valid across extension upgrades. Long-running launchers now use a persistent hook copy instead of a removable VSIX path, preventing new children such as Chromium from aborting in dyld after an update. Atomic replacement preserves the binary already mapped by running processes.

## 0.0.8259

- Fix Chromium (Playwright, headless screenshots) never loading a page from a network-scoped terminal: the `getifaddrs` isolation now unlinks other networks' `lo0` aliases instead of leaving them with a NULL `ifa_addr`, which crashed Chromium's network service in a restart loop.

## 0.0.8256

- Release the Docker idle CPU optimizations from 0.0.8254 and 0.0.8255 to the Marketplace: share discovery snapshots, use lifecycle events with bounded recovery polling, and avoid Compose revalidation for terminal-only shared-state changes.

## 0.0.8255

- Keep Docker idle when another VS Code window only changes terminal attachments. Shared-state reload now validates only changed Compose networks, including additions, removals, and ownership moves; JSON row/property order does not trigger runtime work.
- Apply incoming shared documents immediately while coalescing slow routing work into one serial queue. Preserve trailing changes and failed recovery scopes, and reuse already validated overrides during route-file publication.

## 0.0.8254

- Reduce Docker background work by sharing one container snapshot between service discovery and Compose routing, and by polling every five minutes while healthy lifecycle events cover all active runtimes. Retain one-minute recovery polling when event coverage is unavailable or incomplete.
- Filter Docker healthcheck and exec events at the daemon, serialize event bursts with a trailing refresh, and limit Compose override validation to the affected projects or known containers. Reconnection immediately catches up missed changes.
- Preserve stopped Compose services as attachment candidates without publishing live routes for them, and share concurrent or failed inspect attempts within each refresh snapshot.

## 0.0.8253

- Restore Linux native builds with platform-specific process environment lookup and libc symbol declarations.
- Verify all four native Marketplace targets in CI, including installation and activation of each packaged VSIX in a fresh VS Code profile.
- Publish route files during sustained traffic and move route/DNS file operations off the control loop, with bounded queues, completion receipts, revision checks, and retryable partial failures.
- Keep DNS publication and status requests responsive during listener scans and slow socket reads; preserve accepted mutations and complete half-closed responses.
- Revalidate queued HTTP routes before connecting and preserve raw TCP half-close behavior.
- Reduce large network-table construction cost while preserving route ownership and output order.

## 0.0.1

Initial release.

- Publish as a general Marketplace release and ship a dedicated extension icon.
- Add drag-and-drop terminal attachment from terminal rows onto logical network rows.
- Add binding preset save/apply commands and terminal network reset actions.
- Add logical network records, terminal attachments, and host port exposures backed by the local TCP proxy runtime.
- Restore persisted logical networks, terminal attachments, and active host exposures when the extension starts.
- Document the `newdlops.portmanager` Marketplace publishing flow, including prechecks, VSIX install verification, publish commands, and native hook build/codesign checks.
- Use one local Port Manager agent per OS user and share state across VS Code windows.
- Scan local listening TCP ports and show externally occupied ports in the sidebar.
- Detect VS Code terminal bind/listen failures and offer a routed rerun through the local agent.
- Start managed development processes from VS Code.
- Keep sidebar row selection separate from browser opening.
- Clear live routed URLs when managed processes stop.
- Add hashed logical routing so requested ports can remain unoccupied while actual bind ports live in a virtual range.
- Inject logical route metadata through `PORT_MANAGER_*` environment variables and a dynamic route table file.
- Detect requested port conflicts before launch.
- Route requested ports to available actual ports.
- Inject the actual port through `PORT`, `${port}`, or `--port`.
- Show managed processes and logical requested port -> actual port mappings in the sidebar.
- Stop, restart, remove, open, and copy routed process URLs.
- Register already running processes for sidebar management.
