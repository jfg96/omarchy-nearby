# Changelog

## 1.2.17-dev

- Preserve replaced files and pre-existing folders on cancellation. Restrict
  partial cleanup to files owned by Nearby. Requires helper 1.2.10.
- Keep the selected destination through file and clipboard selection. Detect
  source replacement before upload. Allow cancellation during preparation and
  immediately after file acceptance.
- Keep queued offers, timeouts, repair and discovery status in sync. Calculate
  progress and summaries from the accepted files and reduce work for large
  folders and device lists.
- Accept messages up to and including 1 MiB, bound clipboard reads and PIN
  retries, and leave ambiguous numeric hosts and invalid ports as plain text.
- Run the translation checks in both release workflows.

## 1.2.16

- Log the helper's routine discovery traces, such as timings, interfaces and
  the names of devices found, at debug level instead of as warnings. Failures
  and any message Nearby does not recognise are still logged as warnings.

- Align the popup with Omarchy's own panels. **Rescan** moves to the header as
  an icon beside the switch, as the network panel shows its quick actions. The
  receive folder and the PIN follow the devices under a **Receiving** section,
  one row each, with the current value at the far end. **Done** shows an icon
  like the **Copy** beside it.

## 1.2.15

- Use Omarchy's active color for Nearby's vector bar icon while a request,
  transfer or PIN prompt is active.

- Keep every received text until it is copied or dismissed. Another offer or
  a newer text is shown first, and the earlier text returns after it instead
  of being lost. A request that arrives while a text is being delivered is
  shown first rather than left waiting behind the text. Received text names
  the device that sent it, and stays available when copying it fails.

## 1.2.14

- Open a received link in the browser: when a message is a single web link,
  its result offers **Open** and the site it leads to, beside Copy and Done.

- Keep the title of a result, such as "Received", and the header of a
  request or transfer when a device announces itself. A phone with LocalSend
  open turned them into "Ready".

## 1.2.13

- Show what a receive saved in Files from its result: a row with a folder icon
  replaces the file name the result already showed, so no button is added.
  One file, or the folder the sender chose, is selected; several loose files
  open the save folder. The received item is never opened.
- Announce a transfer that ends while its result is not on screen: what was
  received or sent, or why it failed. Clicking a finished-receive notification
  opens the panel on its result while it is still shown.

## 1.2.12

- Read Nearby settings from every Omarchy bar section, including `centerBegin`,
  `centerEnd` and `tray`, so the receiver follows its saved state after an upgrade.
- Switch to the neighbouring bar panel with Tab, like Omarchy's own panels.
- Follow Omarchy's animation setting and its motion guidance in the panel.
- Say when a setting cannot be saved because Nearby's `shell.json` entry is a
  bare id, and keep the receiver running instead of stopping it.

## 1.2.11

- Show the real total in an incoming request. A sender could declare sizes
  whose sum wrapped around, so a huge transfer appeared as a small one.

- Remove line breaks and direction marks from aliases and file names, and bound
  aliases in the device list, so a name reads as what it is:
  `invoice\u202Efdp.exe` could display as a PDF.

- Fix a receive staying on screen forever when a late event from a cancelled
  transfer arrived after the next one was accepted.

- Refuse a send too large for one helper command, instead of leaving every
  later send silently doing nothing until Nearby restarted.

- Raise at most one incoming-request notification every few seconds, since a
  device on the network could otherwise fill the notification history.

- Remove partial files when Nearby is turned off during a receive.

- Cancel a transfer while receiving it. Everything that transfer saved is
  deleted, including files that had already arrived and the folders it
  created; anything already there stays. Requires helper 1.2.9.

## 1.2.10

- Require rustls 0.23.46 in the helper (GHSA-c8m5-c952-6cm4,
  GHSA-h2v8-394m-p7vv, GHSA-vp88-798v-h67f, GHSA-w44r-93j7-qv28). Nearby does
  not use the affected Debug output, Brotli decompression or ECH, and
  certificate and fingerprint verification are unaffected. Requires helper
  1.2.8.

- Convert a received TIFF or BMP picture to its preview in a separate
  ImageMagick process, like HEIC, instead of decoding it inside the desktop
  shell. Only PNG, JPEG, WebP and GIF are decoded by the shell again.

- Show the speed and time left under the percentage while sending or
  receiving, averaged over the last few seconds.

- Show an incoming text message in its request before it is accepted, and
  call it a message in the summary and notification instead of the random
  item name the sender chose. The notification never carries the text.

- Say how to turn Nearby on when it is off, as Omarchy's Bluetooth panel
  does, instead of repeating that it is off.

- Act on Enter or Space in the popup only once an arrow key has shown the
  cursor, as Omarchy's own panels do. The popup takes the keyboard when it
  opens, and a key typed for another window at that moment turned Nearby off,
  or accepted a transfer when a request was on screen.

- Show transfer and PIN errors in the display language. The helper now names
  each failure with a stable code beside its English message, including disk
  full and damaged files when receiving, and the panel translates it.

## 1.2.9

- Click an incoming-transfer notification to open Nearby's panel on that
  request, ready to accept or decline. The click only opens the panel, and
  does nothing once the request has expired or been answered, including from
  the notification history. Shells whose notification helper predates click
  actions keep the plain notification. Received-text notifications are
  unchanged.

- **Send clipboard** also sends a picture, such as a screenshot, as a file
  when the clipboard holds no text. Text still wins when both are offered.

- Preview a received BMP, TIFF, HEIC/HEIF, AVIF or JPEG XL picture and copy
  it as an image, like PNG, JPEG, WebP and GIF. HEIC, AVIF and JPEG XL, which
  phones often save photos in and a stock shell cannot decode, are converted
  to a PNG preview by ImageMagick in a separate process.

## 1.2.8

- Publish and select helper 1.2.7 for Linux aarch64 as well as x86_64, so
  Nearby can run on ARM machines such as Apple Silicon Macs with omarchy-mac,
  the Asahi-based Omarchy port, without a local build. The launcher picks
  the helper matching the machine and verifies its exact size and SHA256.
  CI and release verification run natively on both architectures.

## 1.2.7

- Separate the device list from the receiver actions with a rule, dim
  **Rescan**, **PIN**, **Save to** and **Use Downloads** like **Back**, and
  align their icons in one column. The rotating status line no longer repeats
  "Finding devices" while the empty list says the same.

- Follow Omarchy's display language for panel text, notifications and file
  chooser titles, with catalogues for every language in Omarchy's supported
  registry and English fallback on older shells. Localize numbers/plurals and
  mirror Back controls and horizontal navigation for right-to-left languages.
  Helper diagnostics remain unchanged. CI requires every supported catalogue
  and every translation key.

- Choose the folder received files are saved to with **Save to** in the
  panel. The choice is kept in Nearby's `shell.json` entry and applied by
  restarting the receiver. **Use Downloads** removes it again, also when the
  chosen folder has become unavailable and the receiver cannot start. The home
  folder and the folders above it are refused.

- Offer **Copy** for a single received file, so it can be pasted without
  opening a file manager, and preview it when it is a PNG, JPEG, WebP or GIF
  picture. A picture is copied as a PNG image; any other file is copied as a
  file reference.

## 1.2.6

- Require rustls 0.23.45 to reject TLS 1.3 handshake messages crossing
  encryption-level boundaries (GHSA-2mjx-qc3c-rqvc).

- Send folders with relative paths, sorted uploads and the active file name in
  the panel. Explicitly selected directory links are resolved; links inside a
  folder are skipped, and empty directories are not transferred.
- Receive folder hierarchies without overwriting existing files, preserving
  nested paths when adding collision suffixes. Existing directories are merged.
- Reject unsafe offered paths before reserving a session or asking for approval,
  after the incoming PIN gate. Paths allow at most 32 directory levels,
  4096 UTF-8 bytes overall and 255 bytes per component; hidden components,
  empty segments, traversal and Windows separators are refused.
- Fail folder preparation on unreadable entries and unsupported file types,
  bound transfers to 10,000 files and 2 MiB of serialized offer JSON, and allow
  cancellation during directory scans.

## 1.2.5

- Show the Nearby logo in the bar and in the panel header instead of a generic
  icon glyph.
- Qualify the palette as `Commons.Color` so it is not shadowed by the
  `Color` singleton that QtQuick exports since Qt 6.12, which left the
  panel's fallback colours and the logo's default colour undefined.

## 1.2.4

- Render every panel text as plain text, so a peer alias containing markup
  can no longer load remote images when a transfer is in progress.
- Bound every request Nearby makes to another device: connections time out
  after 5 seconds, registration and cancel requests after 10 seconds, and
  responses are size-limited, so a device on the network can no longer hold a
  request open forever or make the helper buffer an unbounded answer.
- Answer multicast announcements at most once per address every 5 seconds and
  at most 8 at a time. Previously every announcement datagram made Nearby open
  a new connection to the address it named.
- Send the device list to the shell only when a device appears or changes,
  at most 10 updates per second after a short burst, coalescing the rest into
  one refresh per second. A flood of discovery traffic could otherwise keep the
  desktop shell busy re-sorting the list.
- Never accept a plain HTTP announcement for a device already seen over HTTPS.
  Such an announcement could previously replace the device's entry, so files
  sent to it went unencrypted to the announcing address.
- Start incoming-transfer notifications with fixed text and escape the sender
  and file names. A sender alias such as `--image=…` was read as an option by
  Omarchy's notification command, and markup in it was rendered.
- Read `user-dirs.dirs` only as a regular file of at most 16 KiB owned by the
  user or root, without blocking on a FIFO, and ignore relative download
  locations. Startup previously read the whole file and could hang on a FIFO.

## 1.2.3

- Reject incoming upload chunks before writing if they exceed the accepted
  file size, discard partial files and roll back receive progress on failure.
- Accept each incoming file at most once per session: reject uploads of a
  file already received or still uploading, and name partial files randomly
  instead of from sender-supplied identifiers.
- Reject incoming requests offering more than 10,000 files before reserving a
  transfer or asking for approval.
- Stop writing an incoming upload at its next chunk once the sender cancels or
  the transfer otherwise ends, discarding the partial file.
- Bound what LAN peers can make the receiver hold: at most 64 connections, 16
  per address; 30 seconds for a request head or a non-upload body; and 120
  seconds without data during an upload. The receiver now serves HTTP/1.1 only.
- Release the receiver immediately when a sender cancels while its request is
  awaiting approval, and withdraw the approval prompt. Previously the next
  transfer was refused as busy for several minutes.

## 1.2.2

- Walk receiver security-state directories without following symlinks, check
  ownership on opened objects, and reject relative state roots.
- Persist settings and TLS identity through random exclusive temporary files
  and descriptor-relative atomic publication with file and directory sync.
- Reject unsafe identity files before reading or repairing them, including
  FIFOs and files owned by another user, while retaining valid key material.
- Refuse symlinked or other-user-writable helper-cache ancestors before
  downloading, reusing or replacing a pinned executable.

## 1.2.1

- Reject symlinked, non-regular or foreign-owned receiver settings before
  reading them, including FIFOs that could block helper startup.
- Limit receiver settings to 16 KiB on the opened file while preserving valid
  version-1 settings and incoming PIN behavior.
- Guide users to repair invalid settings while preserving their incoming PIN.

## 1.2.0

- Bound helper commands, outgoing text and the live peer registry so oversized
  local input or LAN identity churn cannot grow memory without limit.
- Validate the persisted TLS certificate and key, derive and repair its
  fingerprint, reject unsafe identity files and replace updates atomically
  without silently rotating valid key material.
- Pin the Linux runner, Rust toolchain and CI actions, and reject Clippy
  warnings so local and hosted validation share a stable baseline.
- Publish build-provenance attestations for release helpers and provide an
  independent workflow that verifies checksum, source, signer and version.
- Restrict helper downloads to HTTPS, cap artifacts at 32 MiB, validate regular
  files and exact hashes, and stage outside the live plugin checkout.
- Separate plugin and helper releases. The checkout now pins an independently
  attested helper by exact tag, asset, size, SHA256, source and workflow; a
  tracked launcher installs it atomically under XDG data, reuses it offline and
  never places a published ELF in the watched plugin tree.
- Make Omarchy's native plugin commands the only install/update path. The panel
  recovery action only prefetches the pinned helper through the same launcher.

## 1.1.4

- Dim the Nearby bar icon while the receiver is disabled, while preserving the
  existing toggle behavior.
- Fall back to the system hostname when the `HOSTNAME` environment variable is
  unavailable, so the helper can still start with a stable device alias.
- Send incoming transfer and text notifications through Omarchy's native
  `omarchy-notification-send` helper. Nearby keeps its own application identity
  so notifications respect Do Not Disturb, and explicitly retains normal
  urgency to preserve the previous popup duration and priority.

## 1.1.3

- Restore the receiver ON/OFF toggle on recent Omarchy releases after the
  third-party plugin security boundary stopped injecting the host `shellConfig`
  object into plugins. Nearby now reads its persisted state compatibly,
  falling back to `~/.config/omarchy/shell.json` when the scoped plugin API
  provides no `shellConfig` while keeping the live injected config
  authoritative on older Omarchy, and continues writing settings through
  Omarchy's scoped `updateEntryInline()` API. The legacy bare-string bar-entry
  promotion now only runs on hosts that genuinely expose the config, so a
  `mutateShellConfig()` that exists but is denied can no longer silently
  swallow the toggle.

## 1.1.2

- Stop duplicating an incoming transfer or received text as a desktop
  notification when the Nearby panel is already open on it. Arrivals the open
  panel holds back instead of displaying — behind a transfer in progress, a PIN
  prompt, or an earlier queued request — are still announced.

## 1.1.1

- Keep the hero status short and readable while showing the complete error
  detail separately below it, so failures remain understandable without
  cropping the panel's primary message.
- Keep mouse hover and keyboard selection in sync. Leaving a button now
  releases the logical cursor in either enter/leave event order, avoiding
  persistent or inconsistent highlights.
- Declare the oldest compatible helper with `minHelperVersion` instead of
  requiring the plugin and helper versions to match exactly. A compatible
  older helper now survives source-only plugin updates, avoiding unnecessary
  reinstalls when the helper protocol has not changed.
- Update an incompatible helper directly from the Nearby panel. The updater
  downloads the matching release asset and its required SHA256 checksum,
  stages them outside the Quickshell-watched plugin tree, and replaces the
  helper only after verification. Network and HTTP failures, missing assets,
  interruptions, and shell reloads leave the previous helper intact and offer
  explicit recovery actions.
- Do not offer an impossible optional helper update from development or other
  prerelease plugin versions that have no downloadable release, while keeping
  recovery available when the installed helper is genuinely incompatible.
  The fallback `Copy command` and `Copy link` actions are now reachable and
  activatable with the panel's keyboard navigation.

## 1.1.0

- Add a user-configured, persistent PIN for incoming text and file transfers.
  PIN changes take effect without restarting the receiver or interrupting an
  already authorized transfer, while normal Accept/Decline remains required.
- Match LocalSend's three-attempt receiver lockout semantics and keep failure
  tracking bounded per source IP.
- Accept and correctly encode general PIN values when sending to LocalSend,
  instead of restricting the prompt to numeric values.
- Store incoming PIN configuration in a private atomic settings file, load it
  before receiver startup and fail closed if that security state is invalid.

## 1.0.7

- Keep the helper's running state bound to the receiver setting across startup
  retries, so toggling Nearby off and on can recover after a port conflict.

## 1.0.6

- Report a confirmed local port conflict from a structured helper event instead
  of treating every failure before receiver startup as port 53317 being busy.
- Run one helper per shell session instead of one per monitor. The bar builds a
  widget for every screen, so on a multi-monitor setup each extra copy started
  its own helper, lost the race for the LocalSend port, and reported "Nearby
  backend could not start" while the first copy held the port and worked. The
  helper, the transfer state, and the `oma.nearby` IPC target now live in a
  `service` entry point that the shell loads once, and each bar widget is a
  view onto it. The IPC target was registered once per monitor for the same
  reason, and the shell kept only the first registration.
- Keep a receiver the user turned off turned off. The setting is now read from
  `shell.json` rather than pushed in by a bar widget. Widgets are built once per
  monitor and receive their settings a tick after they are created, so the first
  value one could report was the default rather than the persisted entry, and a
  persisted `receiverEnabled: false` was replaced by the default on every start:
  the helper ran, bound port 53317 and announced itself on the network. Reading
  the entry directly also means the persisted setting and the effective setting
  are the same value and cannot drift apart.
- Retry a helper that exits before it is ready, on the same bounded schedule
  used for one that stops later. A port conflict skipped the retries entirely
  and reported a permanent failure on the first exit.
- Say what actually failed when the receiver cannot start. A taken port now
  names port 53317 rather than advising a reinstall, which never frees it, and
  the reinstall advice moved to the case it fixes: a helper binary that is
  missing and never launches at all.

## 1.0.5

- Present the Nearby TLS identity when sending. LocalSend peers ask for a client
  certificate during the handshake, so outgoing HTTPS transfers to peers that
  require one no longer abort with `certificate required` and surface as
  "Transfer failed".
- Choose files with `omarchy-file-select` instead of `zenity`, which Omarchy does
  not ship. Selecting files opened nothing at all on a stock system.
- Report a helper command that never launched. Quickshell signals that by
  returning `running` to false without an exit code, so the previous checks for
  exit code 127 could not run and the failure was silent.

## 1.0.4

- Fix copying received text with the Quickshell `Process` API and keep repeated
  clipboard copies working.
- Queue incoming transfer requests so simultaneous approvals are handled in
  order instead of replacing one another.
- Support sending files and clipboard text to PIN-protected LocalSend receivers,
  including clear retry, cancellation, and rate-limit feedback.
- Keep outgoing clipboard contents in memory rather than writing plaintext to a
  temporary file.
- Isolate incoming, outgoing, PIN, and deferred-text state across cancellation,
  expiry, helper restarts, popup visibility changes, and late transfer events.
- Improve received-text and terminal-state navigation for both mouse and keyboard,
  with clearer wrapped status and error messages.
- Add comprehensive frontend state-transition coverage and run it in normal CI
  and release validation.

## 1.0.3

- Read the frontend version from the plugin manifest so strict helper version
  checks work with Omarchy/Quattro's curated runtime widget metadata.

## 1.0.2

- Correctly accept published, non-draft GitHub releases in the installer.

## 1.0.1

- Fix the release workflow installation of the third-party license generator.

## 1.0.0

- Initial public release.
- Native send/receive UI for Omarchy.
- LocalSend-compatible discovery and transfers.
- Multicast-first discovery with cache-first and subnet HTTP fallbacks.
- Incoming/outgoing progress, cancellation and robust file finalization.
- Optional GitHub Release helper for installing without a Rust toolchain.
- Strict plugin/helper version check with a clear recovery message.
- Backend restart attempts only after a helper has reached the ready state.
