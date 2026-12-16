# Vendored `localsend-rs` maintenance record

[Documentation index](README.md#documentation) ·
[Development and validation](CONTRIBUTING.md)

## Purpose

Nearby vendors a locally modified copy of `localsend-rs` at
`backend/vendor/localsend-rs`. The helper consumes it as a path dependency with
the `https` feature and without the crate's default CLI features.

This document records engineering and maintenance history for the local copy.
Licensing attribution remains in `THIRD_PARTY_NOTICES.md` and in the notices
retained inside the vendored tree.

The entries below have a deliberately narrow meaning: Nearby's Git history
records these modifications to the vendored tree after its initial import. They
must not be read as a complete list of differences from current upstream.

## Local changes for Nearby helper 1.2.10

- The opt-in pending request method `accept_tracked` reports acceptance through
  the event stream before progress or text. File offers include the new session
  ID. Only tracked sessions report newly created directories and published
  files with their filesystem metadata. Nearby decides whether to roll back.
- Upload handlers own a newly created partial through an open descriptor.
  Linux uses the existing libc dependency directly for the optional
  `user.nearby.partial` marker. The helper uses this marker and an exclusive
  lock to distinguish stale partials after a crash. Unmarked files stay.
- The upload client can stream an already checked descriptor. The receiver
  moves the complete accepted map or filters by a set, caches its byte total,
  and shares idle expiration between new offers and the periodic sweep.
  The inline message limit includes 1 MiB.
- The CLI and TUI ignore the additional tracking events. The local README and
  technical guide omit upstream-only files absent from this copy. No upstream
  version or license change.

## Upstream provenance

- Upstream project: <https://github.com/CrossCopy/localsend-rs>
- Local path: `backend/vendor/localsend-rs`
- Package metadata version in the vendored tree: `0.1.2`
- Upstream base commit of the original import:
  `71027deebe4ddd0ebcfa0afea898d1e8bf90a922` (2026-07-16, `feat: expose
  transfer progress and test rate controls`), identified by content comparison

The original tree appears in Nearby commit `80fad5e` (`Initial release`). No
upstream commit matches it exactly, because the import already contained
changes made before Nearby's first commit. Comparing the imported tree with
every upstream commit identifies `71027de` as its base:

- `Cargo.toml` is byte-identical to that revision and to no other.
- It has the fewest differing lines of any upstream commit. The last upstream
  commit before the import, `9092239` (2026-08-06), differs considerably more.
- The remaining differences outside `src/` and `tests/` are upstream repository
  files that were not imported, such as `docs/`, `e2e/` and agent configuration.
- The differences in `src/` (786 insertions and 194 deletions across 16 files)
  and `tests/` (98 insertions and 6 deletions across 4 files) are Nearby
  integration changes, for example the `.nearby-` partial-file prefix, discovery
  with a TLS identity, `PeerRegistered` and `TransferRequestExpired` events, and
  throttled progress events.

These pre-import changes are not recorded in Nearby's Git history and are not
individually documented below. No upstream SHA should be inferred from the
package version.

Commit `0ac2d7d` (`Support installation with Omarchy plugin manager`) later
moved the tree from `oma.nearby/backend/vendor/localsend-rs` to its current path.
Git records every vendor file in that commit as a 100% content-preserving rename,
so it is not a local `localsend-rs` patch.

After that relocation, Nearby's history records eight content-changing vendor
commits. Their cumulative diff is 621 insertions and 79 deletions across ten
files:

| File | Insertions | Deletions |
| --- | ---: | ---: |
| `Cargo.lock` | 3 | 2 |
| `Cargo.toml` | 1 | 0 |
| `src/client/client.rs` | 81 | 11 |
| `src/client/mod.rs` | 1 | 1 |
| `src/discovery/http.rs` | 142 | 33 |
| `src/discovery/multicast.rs` | 29 | 8 |
| `src/server/pin.rs` | 65 | 22 |
| `src/server/server.rs` | 16 | 0 |
| `tests/conformance_pin.rs` | 146 | 1 |
| `tests/interop_upload.rs` | 137 | 1 |

## Local modification policy

The vendored `localsend-rs` tree is intentionally frozen by default. Nearby
does not track upstream changes automatically. Upstream changes are evaluated
and ported only when they are relevant to security, LocalSend protocol
compatibility, a concrete Nearby bug, or functionality intentionally required by
Nearby. The tree is not routinely refreshed merely to follow upstream HEAD.

## Local modifications

### 1. Prefer `/register` for HTTP discovery

- Nearby commit: `13f43c4` — `Prefer register for HTTP peer discovery`
- Primary file: `src/discovery/http.rs`

The original HTTP/subnet fallback discovered peers with
`GET /api/localsend/v2/info`. Nearby changed this path to prefer
`POST /api/localsend/v2/register`, sending Nearby's local `DeviceInfo` in the
request body.

If `/register` returns a non-success response, returns malformed or unusable
JSON, or otherwise cannot provide usable peer information, discovery falls back
to the legacy `/info` request. The normal HTTP/HTTPS protocol fallback remains
in place. The discovered peer is populated with the IP, port, and protocol of
the connection that actually succeeded.

Nearby needs this behavior so fallback discovery participates in LocalSend's
registration mechanism instead of relying exclusively on the legacy `/info`
endpoint. Retaining `/info` preserves compatibility with older or unusual peers.

The HTTPS-to-HTTP discovery regression test was strengthened to wait for and
assert a `ServerEvent::PeerRegistered` event. Finding a peer alone is not enough
for that test: the event proves that discovery used `/register`.

If upstream adopts `/register`-first discovery, compare its semantics before
dropping this patch. In particular, do not remove the legacy `/info` fallback
merely because upstream adds `/register`.

### 2. Expose real IPv4 interface netmasks

- Nearby commit: `ed6cd3a` — `Respect interface netmasks in subnet discovery`
- Primary file: `src/discovery/multicast.rs`

This patch adds:

```rust
local_ipv4_interfaces_with_netmasks() -> Result<Vec<(Ipv4Addr, Ipv4Addr)>>
```

The helper obtains the interfaces used for LocalSend multicast, obtains their
real IPv4 netmasks through `if_addrs`, matches the netmask information by
interface name and address, and returns `(IPv4 address, IPv4 netmask)` pairs. It
continues to reject unsuitable addresses, including unspecified, loopback, and
link-local addresses. The existing address-only helper remains available and
derives its result from the richer representation.

Nearby needs the actual network mask so its fallback scanner does not have to
assume every LAN is a `/24`.

The scope boundary matters: the vendor patch exposes only the address and
netmask. Nearby's own backend calculates CIDRs and ranges, chooses interfaces,
bounds large scans, applies the `/22` and local-`/24` limits, and orchestrates
cache-first and fallback behavior. Those policies are not vendor modifications.

### 3. Preserve cached peer port and protocol during revalidation

- Nearby commit: `068fe7e` — `Preserve cached peer ports and protocols`
- Primary file: `src/discovery/http.rs`
- Regression test: `cached_probe_uses_the_peers_custom_port_and_protocol`

The generic explicit-host scanner starts from an IP address. Reducing an already
known and cached peer to only its IP loses its advertised or custom port and its
known HTTP/HTTPS protocol. Revalidation could therefore probe different
connection coordinates from those on which the peer was discovered.

This patch adds the device-aware incremental API
`scan_devices_incremental_with_limit(...)`, which accepts complete `DeviceInfo`
objects, and a known-device probe path that starts with the cached peer's IP,
port, and protocol. If the cached protocol fails, the alternate HTTP/HTTPS
scheme may still be tried on the same peer port. The lower-level HTTP probe now
accepts an explicit `(ip, port, protocol)`, and the generic incremental scanner
can carry targets other than strings so complete devices can flow through it.

The regression test runs a peer over HTTP on a non-default dynamic port while
the scanner itself is configured differently. It verifies that revalidation
finds exactly that peer, preserves the remote port, and records the protocol
that succeeded.

If upstream gains explicit-port probing, do not assume the entire patch is
obsolete. Check whether it also preserves the cached protocol preference and
provides the incremental, device-aware behavior Nearby consumes.

### 4. Upload clipboard and text payloads directly from memory

- Nearby commit: `22f39cf` — `fix: keep clipboard uploads in memory`
- Files: `src/client/client.rs`, `src/client/mod.rs`, and
  `tests/interop_upload.rs`
- Regression test: `uploads_in_memory_bytes_without_a_source_file`

This patch adds `LocalSendClient::upload_bytes(...)` for uploading an in-memory
`Vec<u8>` rather than requiring a source path. It constructs the normal
LocalSend `/upload` request, supplies the correct `Content-Length`, wraps the
payload as a streaming reqwest body, uses the existing progress callback, and
accepts both `200 OK` and `204 No Content`. Other HTTP responses continue through
the normal LocalSend error mapping. `ProgressCallback` is also re-exported from
`client/mod.rs` so Nearby can use the shared progress API.

Clipboard and text payloads already exist in memory. Without this API, Nearby
would need to create a temporary file, write the clipboard data to disk, upload
that file, and then clean it up. Normal file transfers continue to use the
existing streaming file-upload path.

The integration test prepares a normal upload session, uploads an in-memory
payload without a source file, and verifies the exact received bytes, completed
session, and final progress count.

### 5. Match official LocalSend receiver PIN enforcement and allow live changes

- Nearby commits: `3b842ca`, `e51e10d` and `f08c52a`
- Files: `Cargo.toml`, `Cargo.lock`, `src/server/pin.rs`,
  `src/server/server.rs`, and `tests/conformance_pin.rs`

The imported PIN gate counted a missing PIN as a failed attempt, kept an
unbounded IP map and applied a five-minute cooldown. LocalSend 1.18.1 instead
counts only supplied incorrect values, blocks after three failures without a
timer and bounds failure state to an LRU cache of 200 IPs. Nearby now follows
those semantics.

`PinGate::set_pin(...)` and `LocalSendServer::set_pin(...)` expose the existing
authentication state to Nearby's long-lived helper. Changing or disabling the
credential clears stale failure state and affects only future prepare-upload
checks; it does not restart the listener or invalidate an authorized session.
Conformance tests cover status codes, event suppression, counter reset and live
changes, while the upload integration test proves an authorized transfer
survives a credential change.

### 6. Encode outgoing PIN query values

- Nearby commit: `74bd876`
- Primary file: `src/client/client.rs`
- Regression test: `prepare_upload_url_round_trips_reserved_and_unicode_pin_characters`

The imported client interpolated a PIN directly into the prepare-upload URL.
Reserved query characters could therefore be parsed as delimiters or fragments
instead of arriving as part of the PIN. Nearby now builds the URL with
`reqwest::Url` and appends `pin` through its query serializer. Tests cover
spaces, Unicode, `+`, `&`, `#` and `%` round-tripping unchanged.

### 7. Bound incoming upload writes to the accepted file size

- Nearby change: `fix: reject oversized uploads before writing`.
- Files: `src/server/state.rs`, `src/server/handlers.rs`, and
  `tests/conformance_upload.rs`.
- Internal API: `write_body_to_file_with_progress` now takes the accepted file
  size from the authorized session metadata.

Previously, the receiver streamed the complete HTTP body to a `.part` file
before comparing its length with the negotiated size. An accepted sender could
therefore consume disk space beyond the approved size, including by keeping an
oversized body open indefinitely.

The writer now converts each chunk length safely and checks the cumulative size
with `checked_add` before writing. A chunk that would exceed the accepted size
or overflow the counter is rejected in full, without writing any of its bytes,
reporting them as progress, or consuming the rest of the body. Progress advances
only after a successful write. The final exact-size check still rejects truncated
bodies, and SHA256 verification remains before final publication.

The handler retains HTTP `500`, progress rollback, `.part` cleanup and terminal
`SessionFailed` behavior for size failures, without `FileReceived` or
`SessionCompleted`. An oversized upload reports the existing size-mismatch
message rather than a connection-loss message. As with truncated uploads, the
failed session is closed and the sender must prepare a new one before retrying.
The old comment claiming an in-session retry was possible has been corrected;
no retry behavior was changed.

Regression coverage includes a nonterminating stream that exceeds the size in a
later chunk, an oversized first chunk, zero-byte limits, exact-size writes,
checked arithmetic overflow, unchanged progress and throttling, and a raw HTTP
request that must receive rejection before EOF. The HTTP test also checks no
final or partial file remains, progress rolls back, the old token is rejected,
and a fresh exact-size session succeeds.

The direct nonterminating-stream regression was run against the pre-fix writer
and failed because the receiver waited for EOF. The raw HTTP regression also
failed against the pre-fix commit for the same reason and passes with the fix.
Validation results are recorded in `ROBUSTNESS.md`. No new dependencies or public
LocalSend API changes are introduced. Upstream status: not submitted or verified
against a newer upstream revision; retain this patch unless an equivalent
pre-write size bound and its cleanup semantics have been confirmed upstream.

### 8. Accept each incoming file once and name partial files randomly

- Nearby change: `fix: accept each incoming file once per session`.
- Files: `src/core/session.rs`, `src/server/handlers.rs`, and
  `tests/conformance_upload.rs`.
- Public API: `Session` gains an `uploading` set with `begin_upload` and
  `end_upload`; `mark_received` also clears the reservation.

Previously a per-file token stayed valid after its file was received. While
any other file of the session was pending, an accepted sender could upload the
same file again and again, and each repeat was committed as a new copy, so
disk use was bounded only by the sender. Two concurrent requests for one file
also shared a `.part` path derived from the session and file ids: the second
removed and recreated it, and the first then hashed and published the second
request's partial file.

The upload handler now reserves the file under the session lock before any
disk work. A file outside the session, already received or already uploading
gets `409` without writing. Terminal failures still end the whole session,
which drops its reservations; a directory-creation failure releases its own.
Successful receipt moves the file from uploading to received. Partial files
are named `.nearby-<random>.part`, independent of remote identifiers, which also
keeps them within the existing stale-partial cleanup pattern.

Regression coverage uses real HTTP requests for a repeated upload in a
two-file session, a concurrent request against an upload in progress, and a
file id containing `/` and `..`; all three failed before the change. Upstream
status: not submitted or verified against a newer upstream revision.

### 9. Bound the files offered by one incoming request

- Nearby change: `fix: bound files offered by incoming requests`.
- Files: `src/server/handlers.rs` and `tests/conformance_prepare_upload.rs`.

Axum's default 2 MB JSON limit already bounded each prepare-upload body, but
within it a peer could offer tens of thousands of entries. Each was cloned into
the reservation and the pending decision, then forwarded to the approval UI,
and a receiver without an incoming PIN accepts such requests from any peer.

`handle_prepare_upload` now answers `413` when more than 10,000 files are
offered. The check runs after the PIN gate, preserving its `401`/`429`
behavior, and before any session is reserved or event emitted. This is an
intentional divergence: the LocalSend protocol and official receiver define no
file-count limit, so a larger offer from an official client is refused.

Regression coverage offers 10,001 entries to a receiver awaiting decisions and
requires a prompt `413` with no event; it failed before the change because the
request waited for a decision. A boundary test accepts exactly 10,000 files.
Upstream status: not submitted.

### 10. Stop upload writers when their session ends

- Nearby change: `fix: stop incoming uploads when their session ends`.
- Files: `src/core/session.rs`, `src/server/state.rs`, `src/server/handlers.rs`,
  and `tests/conformance_upload.rs`.
- Public API: `Session` gains an `alive` marker; the internal writer takes a
  `keep_writing` check.

Cancelling, failing, sweeping or replacing a session removed it from the
server state, but an upload already streaming kept writing until the body
ended. Its file was then discarded because the session was no longer current,
so the bytes were wasted disk I/O and space for the rest of the body.

Each session now owns an `Arc<()>` marker. The upload writer holds a weak
reference and checks it before every chunk, so it stops at the first chunk
after the session is dropped by any removal path, without writing that chunk
or consuming the rest of the body. The existing failure path rolls back
progress and removes the partial file. Sessions are not cloned elsewhere, so
the marker's lifetime matches the server's current session.

A related condition was reviewed and left unchanged: a pending accept decision
replaces or clears `current_session` without checking that it still holds its
own reservation. That needs the reservation to be swept while the decision is
pending, which takes at least 300 seconds of idleness, while Nearby's accept
timeout is 60 seconds. It is not reachable with Nearby's configuration and has
no deterministic regression without injecting time.

Regression coverage cancels a 1 MiB upload over HTTP, sends one more byte and
requires a prompt non-success response with no file left; it failed before the
change because the writer waited for the rest of the body. Upstream status:
not submitted.

### 11. Bound connections, request heads and request bodies

- Nearby change: `fix: bound receiver connections and request timing`.
- Files: `Cargo.toml`, `Cargo.lock`, `src/server/limits.rs`,
  `src/server/mod.rs`, `src/server/routes.rs`, `src/server/server.rs`, and
  `tests/conformance_limits.rs`.
- Public API: `ServerLimits` and `LocalSendServerBuilder::limits`.
- Dependencies: `axum-server` is no longer optional; the `https` feature now
  enables its `tls-rustls` feature. `hyper-util` becomes a direct dependency
  for `TokioTimer`; it was already in the dependency graph, so no new crate is
  introduced.

After the TLS handshake, which `axum-server` bounds to 10 seconds, nothing
bounded a connection. Hyper's default 30-second header read timeout requires a
timer, and neither `axum::serve` nor `axum-server` configured one, so hyper
disabled it. Bodies had no time limit, `axum`'s `Json` extractor buffers up to
2 MB, and connections were unlimited. Any LAN peer, without a PIN or approval,
could hold unbounded memory by keeping connections with partial bodies open.
The server also negotiated HTTP/2, whose streams had no header timeout.

Both protocols now serve through `axum-server` with the same configuration:

- HTTP/1.1 only, with a `TokioTimer` and a 30-second header read timeout,
  which also closes idle kept-alive connections. HTTPS advertises only
  `http/1.1` over ALPN, so clients that offer HTTP/2, including Nearby's own
  `reqwest` client, fall back to HTTP/1.1. LocalSend clients use HTTP/1.1.
- A connection acceptor admitting at most 64 connections, 16 per IP address,
  ahead of TLS. Refused connections are dropped; each slot is released when its
  stream is dropped.
- Every route except upload must receive its whole body within 30 seconds of
  the request head. Handler work afterwards, notably the accept decision in
  prepare-upload, is not limited. `/register` bodies are limited to 64 KiB.
- Upload bodies may pause for at most 120 seconds between chunks. The timer
  runs only while the writer waits for the next chunk, so disk writes and the
  SHA256 check after the body are not counted.

The limits bound memory but do not prevent a peer from occupying connection
slots while it keeps opening connections; `docs/SECURITY.md` states this.

Regression coverage is listed in `ROBUSTNESS.md`. Seven regressions failed with
the limits configured but not enforced; two guards confirm that a slow accept
decision and a slow but steady upload are unaffected. Upstream status: not
submitted.

### 12. Release a pending reservation when the sender abandons it

- Nearby change: `fix: release the receiver when a pending sender cancels`.
- Files: `src/server/handlers.rs` and `tests/conformance_prepare_upload.rs`.

LocalSend clients cancel a request that is awaiting approval by closing the
connection; they have no session id to send to `/cancel` yet. Hyper then drops
the prepare-upload handler while it waits for the decision, so neither the
decline path nor the accept timeout ran. The placeholder reservation stayed in
`current_session`, every new offer received `409` until the idle sweep removed
it after at least 300 seconds, and the local prompt remained although its
decision could no longer be delivered. The same behavior occurs in 1.2.2.

`handle_prepare_upload` now holds a guard from the moment it reserves the
session until the reservation is replaced or cleared. If the handler is
dropped first, the guard releases the reservation, when it is still current,
and emits `TransferRequestExpired` for a prompt that was still awaiting a
decision, which the helper already forwards as `incoming_expired`.

The regression drops a raw sender while its request awaits a decision. It
failed before the change because no expiry arrived; it now requires a prompt
expiry, rejects a late accept and sends a retry through the normal decision
flow instead of `409`. Upstream status: not submitted.

### 13. Bound outgoing requests and the responses peers send back

- Nearby change: `fix: bound outgoing requests and peer responses`.
- Files: `src/client/client.rs`, `src/client/mod.rs`, `src/discovery/http.rs`,
  and `tests/conformance_client_limits.rs`.
- Public API: `ClientLimits` and `LocalSendClient::with_limits`.

`LocalSendClient` had no connect or request timeout and read every response
body whole (`bytes()` and `json()`). Discovery probes had a two-second timeout
but no size limit. Any host the client talks to, including one that only sent
a multicast announcement naming its address, could keep a request open forever
or stream an unbounded body into memory.

- Every client connects with a five-second timeout.
- `/register` and `/cancel` must finish within ten seconds.
- `/register` and `/info` answers are read up to 64 KiB, prepare-upload
  answers up to 2 MiB, in both the client and discovery probes. A body that
  announces or reaches a larger size is rejected without reading further.
- Uploads and the prepare-upload decision keep no overall time limit: they last
  as long as the transfer or the receiving user's decision, and the helper
  cancels them when the user does.

Five regressions use a fake peer that either never answers or streams an
endless chunked body, and count the bytes it manages to send. Against the
previous client `register` and `cancel` were still waiting after 20 seconds
and `register`, prepare-upload and a discovery probe read the whole 256 MiB
flood. Upstream status: not submitted.

### 14. Bound replies to multicast announcements

- Nearby change: `fix: bound replies to multicast announcements`.
- Files: `src/discovery/multicast.rs` and
  `tests/conformance_multicast_replies.rs`.

The passive listener spawned a reply task for every datagram marked as an
announcement. Each reply built a TLS client, which also generates a placeholder
certificate for the fingerprint verifier, and connected to the address and port
the datagram named. Announcements are single unauthenticated datagrams, so any
LAN host could turn a stream of them into an unbounded number of tasks and
outgoing connections while Nearby was merely enabled, without a PIN or any
user action.

Replies now go through one admission shared by all multicast sockets: at most
eight at a time, at most one per source address every five seconds, and at
most 256 remembered sources. Announcements that get no reply still reach
discovery listeners, so peers are still listed. The per-datagram diagnostic on
stderr is now a `tracing` debug event.

The regressions deliver announcements over loopback to the wildcard-bound
discovery socket and count reply connections at a peer that never answers.
Against the previous listener, 50 announcements from one address opened 50
connections and announcements from 40 addresses opened 40; they now open one
and at most eight. Unit tests cover the interval, the concurrency bound and
source expiry. Upstream status: not submitted.

### 15. Finish pending upload writes before reporting a rejection

- Nearby change: `fix: finish pending upload writes before rejecting a body`.
- Files: `src/server/state.rs`.

`tokio::fs::File::write_all` returns once a chunk is handed to the blocking
pool; only `flush` waits for that write. The upload writer flushed on success
but returned directly from its rejection paths (oversized chunk, ended session,
body error), so a write of an earlier accepted chunk could still be in flight
when the handler inspected or removed the partial file, and an error from that
write was lost. CI exposed it as an intermittent failure of the oversized
stream test, which found the partial file empty.

The writer now flushes on every exit and still reports the rejection that
ended the body ahead of a flush error. Behavior visible to peers is unchanged.

The regression runs the writer on a runtime with one blocking thread that the
body keeps busy before delivering the accepted chunk, so that chunk's write is
queued. Against the previous writer it failed on every run with an empty file;
it now finds the accepted bytes. Upstream status: not submitted.

### 16. Support nested relative paths for folder transfers with symlink protection

- Files: `src/path_safety.rs`, `src/core/file.rs`
- Regression tests: `allows_safe_nested_relative_paths`, `rejects_symlink_in_nested_path`, `commit_temp_file_preserves_nested_directory_structure_on_collision`

The imported tree required `normal_components == 1` in `safe_join`, rejecting
any file whose remote name contained relative directory components. The
LocalSend v2 protocol transmits folder hierarchies by setting `fileName` to a
slash-separated relative path (`folder/sub/file.ext`).

This patch allows multi-component relative paths that remain strictly inside
the destination directory, rejects existing symlinks along the nested path to
prevent parent-directory traversal escapes, and updates `commit_temp_file` so
numeric collision suffixes (`file (1).ext`) preserve parent directory structure
instead of flattening into the root save directory.


The folder patch now also exports `validate_remote_file_name` and the path
limits through `core`. It checks the raw spelling before filesystem
normalization, with at most 32 directory levels, 4096 UTF-8 bytes overall and
255 bytes per component. Empty segments, hidden components and `.` are refused
as well as the existing traversal, absolute-path, NUL, backslash and colon
checks. Unexpected filesystem inspection errors fail rather than being ignored.

`src/server/handlers.rs` validates every offered path after the PIN gate and
10,000-file check, but before reserving a session or emitting a prompt. Invalid
names receive `400`. Existing symlink checks remain at upload and commit time.
The upload byte bound, reservation, random partial filename, cancellation and
flush behavior from entries 7–15 are unchanged. These pathname checks cannot
exclude races with a local process able to modify the Downloads tree; private
state hardening does not apply to received-file publication.

Tests cover raw hidden/dot/empty components, byte/depth boundaries, prompt and
reservation suppression with a valid retry, PIN ordering, and existing or
late-created symlink parents over HTTP. Helper integration tests exercise
ordered folder uploads and nested collisions over HTTP and pinned HTTPS.
The helper owns traversal, cancellation, file-count and outbound JSON budgets;
these are consumer behavior, not additional vendor patches. Empty directories
are omitted and existing directory names merge. This deliberately refuses
hidden files and paths beyond Nearby's limits even from official clients.
Upstream status: not submitted or checked against a newer upstream revision.

### 17. Require the fixed rustls handshake boundary checks

- Files: `Cargo.toml` and `Cargo.lock`.
- Advisory: [GHSA-2mjx-qc3c-rqvc](https://github.com/rustls/rustls/security/advisories/GHSA-2mjx-qc3c-rqvc).

The standalone vendor lockfile used rustls 0.23.36 and the helper lockfile used
0.23.43. Both are affected by rustls accepting TLS 1.3 handshake messages from
the wrong encryption level when coalesced after a key-changing message. The
upstream advisory states that the transcript remains authenticated; this is
not a certificate/fingerprint verification bypass.

The vendor and helper now require and lock rustls 0.23.45, which includes the
upstream fix. Its dependency requirements also advance rustls-webpki to
0.103.15 and, in the standalone vendor graph, aws-lc-rs to 1.18.0 and
aws-lc-sys to 0.44.0, matching the helper's existing AWS-LC versions. There
is no localsend-rs source refresh or change to Nearby's TLS trust policies.

Validation uses the locked helper and vendor suites, including HTTPS
transfers, client authentication and fingerprint rejection. Upstream status:
fixed in rustls 0.23.45; this entry records the local dependency floor and
lockfile update, not a locally implemented TLS patch.

### 18. Require rustls 0.23.46

- Files: `Cargo.toml` and `Cargo.lock`.
- Advisories: [GHSA-c8m5-c952-6cm4](https://github.com/advisories/GHSA-c8m5-c952-6cm4),
  [GHSA-h2v8-394m-p7vv](https://github.com/advisories/GHSA-h2v8-394m-p7vv),
  [GHSA-vp88-798v-h67f](https://github.com/advisories/GHSA-vp88-798v-h67f) and
  [GHSA-w44r-93j7-qv28](https://github.com/advisories/GHSA-w44r-93j7-qv28).

The vendor and helper lockfiles used rustls 0.23.45, which the four advisories
cover. Their exposure in Nearby is limited: neither the helper nor the vendor
formats TLS sessions with `Debug`, rustls is built without Brotli certificate
decompression, and ECH is never configured. A forged ServerHello could at most
make later client connections offer only a classical X25519 key share. None
affects certificate or fingerprint verification.

The vendor and helper now require and lock rustls 0.23.46, which fixes all
four. No other dependency changes in either graph, and there is no
localsend-rs source refresh or change to Nearby's TLS trust policies.

Validation uses the locked helper and vendor suites, including HTTPS
transfers, client authentication and fingerprint rejection. Upstream status:
fixed in rustls 0.23.46; this entry records the local dependency floor and
lockfile update, not a locally implemented TLS patch.

### 19. Let the receiver cancel its current session

- Nearby change: `feat: cancel an incoming transfer`.
- Files: `src/server/server.rs`, `src/server/handlers.rs` and
  `tests/conformance_upload.rs`.
- Public API: `LocalSendServer::cancel_session(&self, session_id) -> bool`.

Only the sender could end an accepted session, through `/cancel`. A receiver
that accepted a transfer by mistake could stop it only by shutting down. The
`/cancel` handler's body is now `cancel_session`, shared with the new public
method: it removes the session only if it is the one named and reports
`SessionCancelled`, so a stale id cannot end a newer transfer. Removing the
session stops the upload writer at its next chunk through the marker from
entry 10, which discards the partial file. Files already published stay at this
level, and the sender's upload ends with a non-success response, as after a
sender cancel; the helper removes a cancelled session's files itself, in
`backend/src/received.rs`. A file is published and reported under the lock this
method needs, so every saved file is reported before `SessionCancelled`. An
upload that is silent when cancelled keeps its partial file until the next
chunk or the 120-second upload pause limit.

Regression coverage cancels a 1 MiB upload from the receiver, requires one
`SessionCancelled`, a prompt non-success response and no file left, and rejects
a stale id and a second cancel. Upstream status: not submitted.

### 20. Report no progress on a session that ended

- Nearby change: `fix: harden receiving after the 1.2.10 review`.
- Files: `src/server/handlers.rs` and `tests/conformance_upload.rs`.

A writer learns that its session ended at its next chunk, up to the 120-second
pause limit later, and then rolled back with a `FileReceiveProgress` event. That
reached consumers after the terminal event, where Nearby could take it for the
next transfer, which is unnamed until its first progress event. The progress
context now holds the session marker from entry 10 and reports nothing once the
session is gone.

The receiver-cancel regression from entry 19 now also requires that no progress
follows `SessionCancelled`; it failed before this change. Upstream status: not
submitted.

## Nearby behavior outside the vendor

The LocalSend 1.18 client-certificate compatibility hotfix is not one of the
vendor patches above. The vendored client already offered
`with_trust_policy_and_identity(...)`; Nearby changed its own caller to reuse the
persistent Nearby TLS identity for outgoing HTTPS connections.

Likewise, Nearby's bounded subnet scanning policy is implemented in Nearby's
backend. The vendor exposes interface and netmask information; the consumer
decides scan ranges, limits, priorities, and cache behavior.

These distinctions must be preserved when comparing the local tree with
upstream. A change in Nearby's integration is not automatically a vendor
modification.

## Upstream refresh procedure

Before replacing or rebasing the vendored tree:

1. Identify the exact upstream revision being considered.
2. Review every locally documented modification.
3. Determine for each modification whether upstream still lacks it, has an
   exact equivalent, has a partial equivalent, or solves the underlying problem
   differently.
4. Port only the patches that remain necessary.
5. Run the vendored crate's full test suite.
6. Run Nearby's backend and frontend CI checks.
7. Perform the relevant real-device LocalSend interoperability smoke tests.
8. Update this document in the same change.

Never replace the vendor and assume that a successful compile proves that local
behavior was preserved.

## Rules for future vendor changes

Every intentional divergence introduced under
`backend/vendor/localsend-rs/` must update this document in the same PR or
commit. Each entry should record:

- its purpose;
- affected files and APIs;
- the behavior changed;
- why Nearby requires it;
- regression coverage;
- the originating Nearby commit or PR when useful; and
- upstream status, if known.

Keep consumer-side Nearby behavior distinct from vendor changes, and distinguish
changes proven by Nearby history from differences observed against a particular
upstream revision.

If upstream later absorbs a local modification, do not erase its history. Mark
the entry as superseded or upstreamed and record the upstream revision or
replacement before removing the local patch.
