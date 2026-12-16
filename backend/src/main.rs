use anyhow::{Context, Result, anyhow};
use localsend_rs::LocalSendServer;
use localsend_rs::client::{LocalSendClient, ProgressCallback, TlsTrustPolicy};
use localsend_rs::core::{MAX_REMOTE_DIRECTORY_DEPTH, validate_remote_file_name};
use localsend_rs::crypto::TlsCertificate;
use localsend_rs::discovery::{Discovery, HttpDiscovery, MulticastDiscovery};
use localsend_rs::error::LocalSendError;
use localsend_rs::protocol::types::FileMetadataDetails;
use localsend_rs::protocol::{DeviceInfo, FileId, FileMetadata, Protocol};
use localsend_rs::server::{LocalSendServerBuilder, PendingRequest, ServerEvent};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::future::Future;
use std::io::{self, Write};
use std::net::Ipv4Addr;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, BufReader};
use tokio::sync::{mpsc, oneshot};

mod downloads;
mod identity;
mod received;
mod secure_state;
mod settings;

const PEER_TTL: Duration = Duration::from_secs(90);
const MULTICAST_GRACE: Duration = Duration::from_secs(1);
const CACHED_PROBE_CONCURRENCY: usize = 5;
const MAX_SUBNET_ADDRESSES: u32 = 1024;
const STALE_PARTIAL_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const NEARBY_PORT: u16 = 53317;
const MAX_OUTGOING_PIN_BYTES: usize = 4096;
const MAX_COMMAND_LINE_BYTES: usize = 2 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 1024 * 1024;
const MAX_PEERS: usize = 256;
/// Peer events the frontend receives immediately in a burst, then per second.
/// Past that, changes are coalesced into one snapshot per flush interval.
const PEER_EVENT_BURST: f64 = 20.0;
const PEER_EVENTS_PER_SECOND: f64 = 10.0;
const PEER_FLUSH_INTERVAL: Duration = Duration::from_secs(1);
/// Fingerprints remembered as HTTPS peers for the helper's lifetime.
const MAX_HTTPS_FINGERPRINTS: usize = 1024;

#[derive(Debug, PartialEq, Eq)]
enum CommandLine {
    Line(Vec<u8>),
    TooLong,
}

struct BoundedLineReader<R> {
    inner: R,
    buffer: Vec<u8>,
    oversized: bool,
    max_bytes: usize,
}

impl<R: AsyncBufRead + Unpin> BoundedLineReader<R> {
    fn new(inner: R, max_bytes: usize) -> Self {
        Self {
            inner,
            buffer: Vec::new(),
            oversized: false,
            max_bytes,
        }
    }

    async fn next_line(&mut self) -> io::Result<Option<CommandLine>> {
        loop {
            let available = self.inner.fill_buf().await?;
            if available.is_empty() {
                if self.buffer.is_empty() && !self.oversized {
                    return Ok(None);
                }
                let result = if self.oversized {
                    CommandLine::TooLong
                } else {
                    CommandLine::Line(std::mem::take(&mut self.buffer))
                };
                self.oversized = false;
                return Ok(Some(result));
            }

            let newline = available.iter().position(|byte| *byte == b'\n');
            let consumed = newline.map_or(available.len(), |index| index + 1);
            let content = &available[..newline.unwrap_or(available.len())];
            if !self.oversized {
                let remaining = self.max_bytes.saturating_sub(self.buffer.len());
                if content.len() <= remaining {
                    self.buffer.extend_from_slice(content);
                } else {
                    self.oversized = true;
                }
            }
            self.inner.consume(consumed);

            if newline.is_some() {
                let result = if self.oversized {
                    CommandLine::TooLong
                } else {
                    CommandLine::Line(std::mem::take(&mut self.buffer))
                };
                self.buffer.clear();
                self.oversized = false;
                return Ok(Some(result));
            }
        }
    }
}

fn valid_outgoing_pin(pin: Option<&str>) -> bool {
    pin.is_none_or(|value| !value.is_empty() && value.len() <= MAX_OUTGOING_PIN_BYTES)
}

fn outgoing_text_within_limit(text: &str) -> bool {
    text.len() <= MAX_TEXT_BYTES
}

/// True when a failure was caused by the LocalSend port already being bound.
///
/// The bind failure surfaces as an `io::Error` several layers down, so the
/// whole chain is searched rather than only the error we were handed. Callers
/// use this to tell a port that is taken, which the user can act on, from a
/// receiver that failed for any other reason.
fn caused_by_port_in_use(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io| io.kind() == std::io::ErrorKind::AddrInUse)
    })
}

fn startup_failure_event(error: &anyhow::Error) -> Option<Value> {
    caused_by_port_in_use(error).then(|| {
        json!({
            "event": "startup_failed",
            "code": "receiver_port_in_use",
            "port": NEARBY_PORT,
        })
    })
}

#[derive(Debug, Deserialize)]
#[serde(tag = "command", rename_all = "snake_case")]
enum Command {
    DiscoveryStart {
        #[serde(default)]
        force_full: bool,
    },
    DiscoveryStop,
    Accept {
        request_id: String,
    },
    Decline {
        request_id: String,
    },
    SendFiles {
        transfer_id: String,
        device: DeviceInfo,
        paths: Vec<String>,
        #[serde(default)]
        pin: Option<String>,
    },
    SendText {
        transfer_id: String,
        device: DeviceInfo,
        text: String,
        #[serde(default)]
        pin: Option<String>,
    },
    CancelOutgoing {
        transfer_id: String,
    },
    CancelIncoming {
        session_id: String,
    },
    SetIncomingPin {
        pin: String,
    },
    DisableIncomingPin,
    Shutdown,
}

struct DiscoveryControl {
    stop: oneshot::Sender<()>,
    started: Instant,
}
struct OutgoingControl {
    id: String,
    cancel: oneshot::Sender<()>,
}
struct OutgoingDone {
    id: String,
    event: Option<Value>,
}
#[derive(Debug, PartialEq, Eq)]
enum SendPayloadOutcome {
    Finished,
    PinRequired,
    InvalidPin,
}

fn pin_failure_outcome(pin_was_provided: bool) -> SendPayloadOutcome {
    if pin_was_provided {
        SendPayloadOutcome::InvalidPin
    } else {
        SendPayloadOutcome::PinRequired
    }
}
struct Peer {
    device: DeviceInfo,
    last_seen: Instant,
}

fn emit(value: Value) {
    println!("{}", value);
}

/// A failure as a stable code the shell translates, and an English message for
/// logs and for shells that predate the code.
fn classify_error(error: &anyhow::Error) -> (&'static str, &'static str) {
    if matches!(
        error.downcast_ref::<LocalSendError>(),
        Some(LocalSendError::RateLimited)
    ) {
        return ("rate_limited", "Too many incorrect PIN attempts");
    }
    let text = format!("{error:#}").to_lowercase();
    if text.contains("offer exceeds 2 mib") {
        (
            "offer_too_large",
            "Too many files or long names: transfer offer exceeds 2 MiB",
        )
    } else if text.contains("10,000 files") {
        ("too_many_files", "Transfer exceeds 10,000 files")
    } else if text.contains("32 levels") {
        ("too_deep", "Folder exceeds 32 directory levels")
    } else if text.contains("unsafe remote file name") {
        (
            "unsafe_path",
            "Unsupported file path: hidden components, unsafe names or path too long",
        )
    } else if text.contains("not valid utf-8") || text.contains("no valid utf-8 name") {
        ("invalid_utf8", "File name is not valid UTF-8")
    } else if text.contains("no transferable files") {
        ("no_files", "Selected folders contain no transferable files")
    } else if text.contains("unsupported entry") {
        (
            "unsupported_entry",
            "Selected folder contains an unsupported entry",
        )
    } else if text.contains("permission") {
        ("permission_denied", "Permission denied")
    } else if text.contains("cannot read") || text.contains("cannot inspect") {
        ("unreadable", "Could not read every selected file or folder")
    } else if text.contains("address already in use") || text.contains("addrinuse") {
        ("port_in_use", "Port 53317 is already in use")
    } else if text.contains("refused") || text.contains("unreachable") {
        ("device_unavailable", "Device unavailable")
    } else if text.contains("timeout") || text.contains("timed out") {
        ("timed_out", "Transfer timed out")
    } else if text.contains("403") || text.contains("rejected") {
        ("declined", "Transfer declined")
    } else if text.contains("401") || text.contains("pin") {
        ("pin_required", "PIN required")
    } else if text.contains("network") || text.contains("socket") {
        ("network_unavailable", "Network unavailable")
    } else {
        ("transfer_failed", "Transfer failed")
    }
}

/// The receiver reports a failed session as free text: its own messages, or an
/// I/O error from saving a file. The text stays the event's message.
fn receive_failure_code(message: &str) -> &'static str {
    let text = message.to_lowercase();
    if text.contains("no space left") || text.contains("quota") {
        "disk_full"
    } else if text.contains("permission denied") || text.contains("read-only") {
        "permission_denied"
    } else if text.contains("symlink") || text.contains("unsafe") {
        "unsafe_path"
    } else if text.contains("did not match")
        || text.contains("integrity")
        || text.contains("validate")
    {
        "integrity_failed"
    } else if text.contains("timed out") || text.contains("timeout") {
        "timed_out"
    } else {
        "transfer_failed"
    }
}

fn event_device(device: &DeviceInfo) -> Value {
    json!({"alias":remote_name(&device.alias, 128),"version":device.version,
        "deviceModel":device.device_model.as_deref().map(|model| remote_name(model, 128)),
        "deviceType":device.device_type,"fingerprint":device.fingerprint,"port":device.port,
        "protocol":device.protocol,"download":device.download,"ip":device.ip})
}

fn valid_remote_text(text: &str, max: usize) -> String {
    text.chars()
        .filter(|c| !c.is_control() || *c == '\n' || *c == '\t')
        .take(max)
        .collect()
}

/// An alias or file name from a peer, on one line and reading as it is stored:
/// direction marks could make `invoice\u{202E}fdp.exe` display as a PDF, and
/// line breaks could imitate the text around it.
fn remote_name(text: &str, max: usize) -> String {
    text.chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    c,
                    '\u{061C}'
                        | '\u{200E}'
                        | '\u{200F}'
                        | '\u{2028}'..='\u{202E}'
                        | '\u{2066}'..='\u{2069}'
                )
        })
        .take(max)
        .collect()
}

/// What a request offers in total. Sizes are the sender's to declare, and a sum
/// that wrapped around would show a huge transfer as a small one.
fn offered_bytes(sizes: impl Iterator<Item = u64>) -> u64 {
    sizes.fold(0, u64::saturating_add)
}

#[derive(Debug, PartialEq, Eq)]
enum PeerUpdate {
    /// Not recorded: incomplete, or a plain HTTP claim on an HTTPS identity.
    Rejected,
    /// Already known with the same details; only its expiry was extended.
    Refreshed,
    /// New or changed, and sent to the frontend.
    Published,
    /// New or changed, left for the next coalesced snapshot.
    Deferred,
}

/// Decides which peer updates reach the registry and the frontend.
///
/// Discovery input is unauthenticated: any LAN host can announce any alias and
/// fingerprint over multicast, HTTP discovery or `/register`, as often as it
/// likes. Each published update is parsed and sorted by the shell's UI thread,
/// so updates are rate-limited and coalesced. An HTTPS peer's fingerprint is
/// what outgoing transfers pin, so a plain HTTP claim to a fingerprint already
/// seen over HTTPS would downgrade that device to an unauthenticated address.
struct PeerGate {
    https_fingerprints: HashSet<String>,
    https_order: VecDeque<String>,
    tokens: f64,
    refilled: Instant,
    snapshot_pending: bool,
}

impl PeerGate {
    fn new(now: Instant) -> Self {
        Self {
            https_fingerprints: HashSet::new(),
            https_order: VecDeque::new(),
            tokens: PEER_EVENT_BURST,
            refilled: now,
            snapshot_pending: false,
        }
    }

    /// Remember HTTPS identities and refuse plain HTTP claims to them.
    fn admits(&mut self, device: &DeviceInfo) -> bool {
        match device.protocol {
            Protocol::Http => !self.https_fingerprints.contains(&device.fingerprint),
            Protocol::Https => {
                if self.https_fingerprints.insert(device.fingerprint.clone()) {
                    self.https_order.push_back(device.fingerprint.clone());
                    if self.https_order.len() > MAX_HTTPS_FINGERPRINTS
                        && let Some(oldest) = self.https_order.pop_front()
                    {
                        self.https_fingerprints.remove(&oldest);
                    }
                }
                true
            }
        }
    }

    fn take_event(&mut self, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.refilled).as_secs_f64();
        self.tokens = (self.tokens + elapsed * PEER_EVENTS_PER_SECOND).min(PEER_EVENT_BURST);
        self.refilled = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            self.snapshot_pending = true;
            false
        }
    }

    fn take_pending_snapshot(&mut self) -> bool {
        std::mem::take(&mut self.snapshot_pending)
    }
}

fn record_peer(
    registry: &Arc<Mutex<HashMap<String, Peer>>>,
    gate: &Arc<Mutex<PeerGate>>,
    device: DeviceInfo,
) -> PeerUpdate {
    if device.fingerprint.is_empty() || device.alias.is_empty() {
        return PeerUpdate::Rejected;
    }
    let mut gate = gate.lock().unwrap();
    if !gate.admits(&device) {
        return PeerUpdate::Rejected;
    }
    let changed = {
        let mut peers = registry.lock().unwrap();
        if expire_peers(&mut peers) {
            gate.snapshot_pending = true;
        }
        if !peers.contains_key(&device.fingerprint)
            && peers.len() >= MAX_PEERS
            && let Some(oldest) = peers
                .iter()
                .min_by(|(fingerprint_a, peer_a), (fingerprint_b, peer_b)| {
                    peer_a
                        .last_seen
                        .cmp(&peer_b.last_seen)
                        .then_with(|| fingerprint_a.cmp(fingerprint_b))
                })
                .map(|(fingerprint, _)| fingerprint.clone())
        {
            peers.remove(&oldest);
            gate.snapshot_pending = true;
        }
        let changed = peers
            .get(&device.fingerprint)
            .is_none_or(|peer| peer.device != device);
        peers.insert(
            device.fingerprint.clone(),
            Peer {
                device: device.clone(),
                last_seen: Instant::now(),
            },
        );
        changed
    };
    if !changed {
        return PeerUpdate::Refreshed;
    }
    if !gate.take_event(Instant::now()) {
        return PeerUpdate::Deferred;
    }
    drop(gate);
    eprintln!("peer registered: {}", remote_name(&device.alias, 128));
    emit(json!({"event":"device","device":event_device(&device)}));
    PeerUpdate::Published
}

fn expire_peers(peers: &mut HashMap<String, Peer>) -> bool {
    let before = peers.len();
    peers.retain(|_, peer| peer.last_seen.elapsed() <= PEER_TTL);
    peers.len() != before
}

fn expire_and_snapshot(registry: &Arc<Mutex<HashMap<String, Peer>>>) -> Vec<Value> {
    let mut peers = registry.lock().unwrap();
    expire_peers(&mut peers);
    peers.values().map(|p| event_device(&p.device)).collect()
}

fn ipv4_prefix_length(netmask: Ipv4Addr) -> Option<u32> {
    let mask = u32::from(netmask);
    let prefix = mask.count_ones();
    let expected = if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    };
    (mask == expected).then_some(prefix)
}

fn http_scan_targets(interfaces: Vec<(Ipv4Addr, Ipv4Addr)>) -> (Vec<String>, Vec<String>) {
    let usable: BTreeSet<Ipv4Addr> = interfaces
        .iter()
        .map(|(ip, _)| *ip)
        .filter(|ip| {
            !ip.is_unspecified()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_multicast()
                && !ip.is_broadcast()
        })
        .collect();
    let mut subnets: BTreeMap<(u32, u32), BTreeSet<Ipv4Addr>> = BTreeMap::new();
    for (ip, netmask) in interfaces {
        if !usable.contains(&ip) {
            continue;
        }
        let Some(prefix) = ipv4_prefix_length(netmask) else {
            continue;
        };
        subnets
            .entry((u32::from(ip) & u32::from(netmask), prefix))
            .or_default()
            .insert(ip);
    }
    let labels = subnets
        .keys()
        .map(|(network, prefix)| format!("{}/{}", Ipv4Addr::from(*network), prefix))
        .collect();
    let targets: BTreeSet<Ipv4Addr> = subnets
        .iter()
        .flat_map(|((network, prefix), local_addresses)| {
            let address_count = 1u64 << (32 - prefix);
            let scan_ranges = if address_count > u64::from(MAX_SUBNET_ADDRESSES) {
                local_addresses
                    .iter()
                    .map(|address| (u32::from(*address) & 0xffff_ff00, 256u32))
                    .collect::<BTreeSet<_>>()
            } else {
                BTreeSet::from([(*network, address_count as u32)])
            };
            scan_ranges
                .into_iter()
                .flat_map(|(scan_network, scan_count)| {
                    (1..scan_count.saturating_sub(1))
                        .map(move |host| Ipv4Addr::from(scan_network + host))
                })
        })
        .filter(|candidate| !usable.contains(candidate))
        .collect();
    (
        labels,
        targets
            .into_iter()
            .map(|candidate| candidate.to_string())
            .collect(),
    )
}

fn cached_candidate_devices(
    registry: &Arc<Mutex<HashMap<String, Peer>>>,
    interfaces: &[(Ipv4Addr, Ipv4Addr)],
) -> Vec<DeviceInfo> {
    let mut candidates = BTreeMap::new();
    let mut peers = registry.lock().unwrap();
    peers.retain(|_, peer| peer.last_seen.elapsed() <= PEER_TTL);
    for peer in peers.values() {
        if let Some(ip) = peer.device.ip.as_deref()
            && let Ok(remote_ip) = ip.parse::<Ipv4Addr>()
            && !remote_ip.is_unspecified()
            && !remote_ip.is_loopback()
            && !remote_ip.is_link_local()
            && !remote_ip.is_multicast()
            && !remote_ip.is_broadcast()
            && interfaces.iter().any(|(local_ip, netmask)| {
                let mask = u32::from(*netmask);
                let remote = u32::from(remote_ip);
                let network = u32::from(*local_ip) & mask;
                ipv4_prefix_length(*netmask).is_some()
                    && (remote & mask) == network
                    && remote != network
                    && remote != (network | !mask)
                    && remote_ip != *local_ip
            })
        {
            let key = format!("{}\t{:05}\t{}", ip, peer.device.port, peer.device.protocol);
            candidates.insert(key, peer.device.clone());
        }
    }
    candidates.into_values().collect()
}

fn remaining_subnet_targets(
    targets: Vec<String>,
    attempted_cached: &HashSet<String>,
    cache_hit: bool,
) -> Option<Vec<String>> {
    if cache_hit {
        None
    } else {
        Some(
            targets
                .into_iter()
                .filter(|ip| !attempted_cached.contains(ip))
                .collect(),
        )
    }
}

async fn multicast_grace_confirmed_round_peer(
    registry: &Arc<Mutex<HashMap<String, Peer>>>,
    grace: Duration,
    round_started: Instant,
) -> bool {
    tokio::time::sleep(grace).await;
    let mut peers = registry.lock().unwrap();
    expire_peers(&mut peers);
    peers.values().any(|peer| peer.last_seen >= round_started)
}

async fn start_active_discovery(
    discovery: MulticastDiscovery,
    identity: DeviceInfo,
    certificate: TlsCertificate,
    registry: Arc<Mutex<HashMap<String, Peer>>>,
    gate: Arc<Mutex<PeerGate>>,
    force_full: bool,
) -> DiscoveryControl {
    let (stop_tx, mut stop_rx) = oneshot::channel();
    let started = Instant::now();
    let snapshot = expire_and_snapshot(&registry);
    emit(json!({"event":"peer_snapshot","devices":snapshot}));
    emit(json!({"event":"discovery_started"}));
    eprintln!("discovery started: +0 ms");
    tokio::spawn(async move {
        let run = async {
            if let Err(error) = discovery.announce_presence_once().await {
                eprintln!(
                    "initial multicast failed: +{} ms: {error}",
                    started.elapsed().as_millis()
                );
            } else {
                eprintln!(
                    "initial multicast sent: +{} ms",
                    started.elapsed().as_millis()
                );
            }

            let retries = discovery.retry_announcements();
            tokio::pin!(retries);
            let grace = multicast_grace_confirmed_round_peer(&registry, MULTICAST_GRACE, started);
            tokio::pin!(grace);
            let retries_finished = tokio::select! {
                found = &mut grace => {
                    eprintln!("grace period finished: +{} ms", started.elapsed().as_millis());
                    if found && !force_full {
                        eprintln!("HTTP fallback skipped: recent multicast peer available");
                        eprintln!("discovery finished: +{} ms", started.elapsed().as_millis());
                        return;
                    }
                    false
                }
                result = &mut retries => {
                    if let Err(error) = result { eprintln!("multicast retries failed: {error}"); }
                    let found = grace.await;
                    eprintln!("grace period finished: +{} ms", started.elapsed().as_millis());
                    if found && !force_full {
                        eprintln!("HTTP fallback skipped: recent multicast peer available");
                        eprintln!("discovery finished: +{} ms", started.elapsed().as_millis());
                        return;
                    }
                    true
                }
            };

            eprintln!(
                "HTTP fallback started: +{} ms",
                started.elapsed().as_millis()
            );
            let fallback = async {
                let scanner = HttpDiscovery::new_with_device_and_identity(identity, &certificate)
                    .context("could not build discovery client")?;
                let interfaces = MulticastDiscovery::local_ipv4_interfaces_with_netmasks()
                    .context("could not enumerate interfaces")?;
                let (subnets, targets) = http_scan_targets(interfaces.clone());
                eprintln!("subnets selected: {subnets:?}");

                let cached = if force_full {
                    Vec::new()
                } else {
                    cached_candidate_devices(&registry, &interfaces)
                };
                let cached_labels: Vec<String> = cached
                    .iter()
                    .map(|device| {
                        format!(
                            "{}://{}:{}",
                            device.protocol,
                            device.ip.as_deref().unwrap_or("unknown"),
                            device.port
                        )
                    })
                    .collect();
                eprintln!("cached candidates: {cached_labels:?}");
                let attempted_cached: HashSet<String> = cached
                    .iter()
                    .filter_map(|device| device.ip.clone())
                    .collect();
                for device in &cached {
                    eprintln!(
                        "cached probe started: {}://{}:{} +{} ms",
                        device.protocol,
                        device.ip.as_deref().unwrap_or("unknown"),
                        device.port,
                        started.elapsed().as_millis()
                    );
                }
                let mut confirmed_cached = HashSet::new();
                scanner
                    .scan_devices_incremental_with_limit(
                        cached.clone(),
                        CACHED_PROBE_CONCURRENCY,
                        |device| {
                            let ip = device.ip.clone().unwrap_or_default();
                            confirmed_cached.insert(ip.clone());
                            eprintln!(
                                "cached peer confirmed: {} alias={} +{} ms",
                                ip,
                                remote_name(&device.alias, 128),
                                started.elapsed().as_millis()
                            );
                            if record_peer(&registry, &gate, device) == PeerUpdate::Published {
                                eprintln!(
                                    "peer emitted to frontend: +{} ms",
                                    started.elapsed().as_millis()
                                );
                            }
                        },
                    )
                    .await?;
                for device in cached
                    .iter()
                    .filter(|device| !confirmed_cached.contains(device.ip.as_deref().unwrap_or("")))
                {
                    eprintln!(
                        "cached probe failed: {}://{}:{} +{} ms",
                        device.protocol,
                        device.ip.as_deref().unwrap_or("unknown"),
                        device.port,
                        started.elapsed().as_millis()
                    );
                }

                let Some(remaining_targets) = remaining_subnet_targets(
                    targets,
                    &attempted_cached,
                    !force_full && !confirmed_cached.is_empty(),
                ) else {
                    eprintln!("CACHE HIT: full subnet scan skipped");
                    eprintln!("HTTP scan finished: +{} ms", started.elapsed().as_millis());
                    return Ok::<(), anyhow::Error>(());
                };
                eprintln!("CACHE MISS: no cached peer confirmed");
                eprintln!(
                    "full subnet scan started: +{} ms",
                    started.elapsed().as_millis()
                );
                scanner
                    .scan_ips_incremental(remaining_targets, |device| {
                        eprintln!(
                            "HTTP peer found: {} alias={} +{} ms",
                            device.ip.as_deref().unwrap_or("unknown"),
                            remote_name(&device.alias, 128),
                            started.elapsed().as_millis(),
                        );
                        if record_peer(&registry, &gate, device) == PeerUpdate::Published {
                            eprintln!(
                                "peer emitted to frontend: +{} ms",
                                started.elapsed().as_millis()
                            );
                        }
                    })
                    .await?;
                eprintln!("HTTP scan finished: +{} ms", started.elapsed().as_millis());
                Ok::<(), anyhow::Error>(())
            };
            tokio::pin!(fallback);
            let fallback_result = if retries_finished {
                fallback.await
            } else {
                tokio::select! {
                    result = &mut fallback => result,
                    result = &mut retries => {
                        if let Err(error) = result { eprintln!("multicast retries failed: {error}"); }
                        fallback.await
                    }
                }
            };
            if let Err(error) = fallback_result {
                eprintln!("HTTP fallback failed: {error:#}");
            }
            eprintln!("discovery finished: +{} ms", started.elapsed().as_millis());
        };
        tokio::select! {
            _ = run => {},
            _ = &mut stop_rx => { eprintln!("discovery cancelled: +{} ms", started.elapsed().as_millis()); return; }
        }
        let _ = stop_rx.await;
        eprintln!("discovery stopped: +{} ms", started.elapsed().as_millis());
    });
    DiscoveryControl {
        stop: stop_tx,
        started,
    }
}

const MAX_TRANSFER_FILES: usize = 10_000;
const MAX_PREPARE_BODY_BYTES: usize = 2 * 1024 * 1024;

// Count the actual escaped JSON without allocating an oversized body.
#[derive(Default)]
struct OfferSize(usize);

impl Write for OfferSize {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let total = self
            .0
            .checked_add(bytes.len())
            .filter(|n| *n <= MAX_PREPARE_BODY_BYTES)
            .ok_or_else(|| io::Error::other("Transfer offer exceeds 2 MiB limit"))?;
        self.0 = total;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn check_offer_size(identity: &DeviceInfo, files: &HashMap<FileId, FileMetadata>) -> Result<()> {
    #[derive(serde::Serialize)]
    struct Offer<'a> {
        info: &'a DeviceInfo,
        files: &'a HashMap<FileId, FileMetadata>,
    }
    serde_json::to_writer(
        OfferSize::default(),
        &Offer {
            info: identity,
            files,
        },
    )?;
    Ok(())
}

// Dropping a cancelled async preparation also tells its blocking walker to
// stop. Dropping a spawn_blocking JoinHandle alone does not stop that work.
struct ScanCancellation(Arc<AtomicBool>);
impl Drop for ScanCancellation {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

#[derive(Debug)]
struct SourceFile {
    path: PathBuf,
    stamp: (u64, u64, u64, i64, i64),
}

impl SourceFile {
    fn stamp(meta: &std::fs::Metadata) -> (u64, u64, u64, i64, i64) {
        (
            meta.dev(),
            meta.ino(),
            meta.len(),
            meta.ctime(),
            meta.ctime_nsec(),
        )
    }

    async fn reopen(&self) -> Result<tokio::fs::File> {
        let file = tokio::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.path)
            .await?;
        let meta = file.metadata().await?;
        if !meta.is_file() || Self::stamp(&meta) != self.stamp {
            return Err(anyhow!("Selected file changed before upload"));
        }
        Ok(file)
    }
}

#[derive(Default)]
struct OutgoingFiles {
    sources: HashMap<String, SourceFile>,
    metadata: HashMap<FileId, FileMetadata>,
    offer_size: OfferSize,
}

impl OutgoingFiles {
    fn add_file(&mut self, path: PathBuf, name: String) -> Result<()> {
        validate_remote_file_name(&name)?;
        if self.metadata.len() >= MAX_TRANSFER_FILES {
            return Err(anyhow!("Transfer exceeds maximum limit of 10,000 files"));
        }
        // Check readability now and never block on a raced-in FIFO or follow a
        // raced-in leaf symlink. Upload still streams the file without caching it.
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
            .with_context(|| format!("Cannot read selected file {}", path.display()))?;
        let file_meta = file.metadata()?;
        if !file_meta.is_file() {
            return Err(anyhow!("Selected entry is not a regular file"));
        }
        let id = FileId::new();
        let meta = FileMetadata {
            id: id.clone(),
            file_name: name,
            size: file_meta.len(),
            file_type: localsend_rs::core::file::get_mime_type(&path),
            sha256: None,
            preview: None,
            metadata: None,
        };
        // Include keys, punctuation and escaping. This bounds accumulation
        // during traversal; check_offer_size includes the identity/envelope.
        if !self.metadata.is_empty() {
            self.offer_size.write_all(b",")?;
        }
        serde_json::to_writer(&mut self.offer_size, &id)?;
        self.offer_size.write_all(b":")?;
        serde_json::to_writer(&mut self.offer_size, &meta)?;
        self.sources.insert(
            id.as_str().to_string(),
            SourceFile {
                path,
                stamp: SourceFile::stamp(&file_meta),
            },
        );
        self.metadata.insert(id, meta);
        Ok(())
    }
}

fn collect_directory_files(
    current: &Path,
    prefix: &str,
    depth: usize,
    files: &mut OutgoingFiles,
    cancelled: &AtomicBool,
) -> Result<()> {
    if cancelled.load(Ordering::Relaxed) {
        return Err(anyhow!("Directory scan cancelled"));
    }
    if depth > MAX_REMOTE_DIRECTORY_DEPTH {
        return Err(anyhow!("Folder depth exceeds limit of 32 levels"));
    }
    validate_remote_file_name(&format!("{prefix}/x"))?;
    for entry in std::fs::read_dir(current)
        .with_context(|| format!("Cannot read selected folder {}", current.display()))?
    {
        if cancelled.load(Ordering::Relaxed) {
            return Err(anyhow!("Directory scan cancelled"));
        }
        let entry = entry.context("Cannot read folder entry")?;
        let file_type = entry.file_type().context("Cannot inspect folder entry")?;
        // Deliberately skip links inside a selected tree; never follow them.
        if file_type.is_symlink() {
            continue;
        }
        let file_name = entry.file_name();
        let file_name = file_name.to_str().context("File name is not valid UTF-8")?;
        let relative_name = format!("{prefix}/{file_name}");
        if file_type.is_dir() {
            collect_directory_files(&entry.path(), &relative_name, depth + 1, files, cancelled)?;
        } else if file_type.is_file() {
            files.add_file(entry.path(), relative_name)?;
        } else {
            return Err(anyhow!("Selected folder contains an unsupported entry"));
        }
    }
    Ok(())
}

fn collect_outgoing_files(paths: Vec<String>, cancelled: &AtomicBool) -> Result<OutgoingFiles> {
    let mut files = OutgoingFiles::default();
    for raw in paths {
        if cancelled.load(Ordering::Relaxed) {
            return Err(anyhow!("Directory scan cancelled"));
        }
        let selected = PathBuf::from(raw);
        // Explicit top-level links are resolved once; links encountered while
        // traversing the selected tree are skipped by collect_directory_files.
        let path = std::fs::canonicalize(&selected).context("Selected path is unavailable")?;
        let meta = std::fs::symlink_metadata(&path)?;
        let name = selected
            .file_name()
            .and_then(|s| s.to_str())
            .context("Selected path has no valid UTF-8 name")?;
        if meta.is_dir() {
            collect_directory_files(&path, name, 1, &mut files, cancelled)?;
        } else if meta.is_file() {
            files.add_file(path, name.to_string())?;
        } else {
            return Err(anyhow!("Selected entry is not a regular file or folder"));
        }
    }
    if files.metadata.is_empty() {
        return Err(anyhow!("No transferable files selected"));
    }
    Ok(files)
}

// Identity, target, payload, authorization and cancellation are independent
// parts of one transfer operation; grouping them would only move this contract
// into a single-use parameter struct.
#[allow(clippy::too_many_arguments)]
async fn send_payload(
    transfer_id: String,
    identity: DeviceInfo,
    certificate: TlsCertificate,
    target: DeviceInfo,
    paths: Vec<String>,
    text: Option<String>,
    pin: Option<String>,
    mut cancel_rx: oneshot::Receiver<()>,
) -> Result<SendPayloadOutcome> {
    if target.ip.as_deref().unwrap_or("").is_empty() {
        return Err(anyhow!("device disappeared"));
    }
    // LocalSend peers request a client certificate during the TLS handshake, so
    // an outgoing transfer has to present the same identity the receiver and the
    // HTTP discovery probes already use. Connecting without one is refused with
    // a `certificate required` alert before the first request is answered.
    let client = if target.protocol == Protocol::Https {
        LocalSendClient::with_trust_policy_and_identity(
            identity.clone(),
            TlsTrustPolicy::new([target.fingerprint.clone()]),
            &certificate,
        )?
    } else {
        LocalSendClient::new(identity.clone())
    };
    let mut metadata = HashMap::new();
    let mut sources: HashMap<String, SourceFile> = HashMap::new();
    let mut text_source = None;
    if let Some(body) = text {
        if body.trim().is_empty() {
            return Err(anyhow!("clipboard empty"));
        }
        let id = FileId::new();
        text_source = Some((id.as_str().to_string(), body.clone()));
        metadata.insert(
            id.clone(),
            FileMetadata {
                id,
                file_name: "message.txt".into(),
                size: body.len() as u64,
                file_type: "text/plain".into(),
                sha256: None,
                preview: Some(body),
                metadata: Some(FileMetadataDetails {
                    modified: None,
                    accessed: None,
                }),
            },
        );
    } else {
        if paths.is_empty() {
            return Err(anyhow!("no files selected"));
        }
        let cancellation = ScanCancellation(Arc::new(AtomicBool::new(false)));
        let cancelled = cancellation.0.clone();
        let scan = tokio::task::spawn_blocking(move || collect_outgoing_files(paths, &cancelled));
        let files = tokio::select! {
            result = scan => result.context("Directory scan failed")??,
            _ = &mut cancel_rx => {
                emit(json!({"event":"outgoing_cancelled","transferId":transfer_id}));
                return Ok(SendPayloadOutcome::Finished);
            }
        };
        sources = files.sources;
        metadata = files.metadata;
    }
    check_offer_size(&identity, &metadata)?;
    let total = metadata
        .values()
        .try_fold(0u64, |total, file| total.checked_add(file.size))
        .ok_or_else(|| anyhow!("Transfer total size overflow"))?;
    let summary = metadata
        .values()
        .map(|f| f.file_name.as_str())
        .min()
        .unwrap_or_default();
    let offered: HashMap<_, _> = metadata
        .iter()
        .map(|(id, f)| (id.clone(), (f.file_name.clone(), f.size)))
        .collect();
    emit(
        json!({"event":"outgoing_preparing","transferId":transfer_id,"name":summary,"count":metadata.len(),"total":total,"target":remote_name(&target.alias, 128)}),
    );
    tokio::select! {
        _ = client.register(&target) => {},
        _ = &mut cancel_rx => {
            emit(json!({"event":"outgoing_cancelled","transferId":transfer_id}));
            return Ok(SendPayloadOutcome::Finished);
        }
    }
    let prepared_result = tokio::select! {
        result = client.prepare_upload(&target, metadata, pin.as_deref()) => result,
        _ = &mut cancel_rx => { emit(json!({"event":"outgoing_cancelled","transferId":transfer_id})); return Ok(SendPayloadOutcome::Finished); }
    };
    let prepared = match prepared_result {
        Ok(prepared) => prepared,
        Err(LocalSendError::InvalidPin | LocalSendError::PinRequired) => {
            return Ok(pin_failure_outcome(pin.is_some()));
        }
        Err(error) => return Err(error.into()),
    };
    if prepared.session_id.as_str().is_empty() {
        emit(json!({"event":"outgoing_done","transferId":transfer_id,"target":target.alias}));
        return Ok(SendPayloadOutcome::Finished);
    }
    let mut completed = 0u64;
    let mut file_entries: Vec<_> = prepared.files.iter().collect();
    if file_entries.is_empty() {
        return Err(anyhow!("No files accepted by receiver"));
    }
    let total = file_entries.iter().try_fold(0u64, |sum, (id, _)| {
        let (_, size) = offered
            .get(*id)
            .context("Unknown file in upload response")?;
        sum.checked_add(*size)
            .context("Transfer total size overflow")
    })?;
    file_entries.sort_by(|(a, _), (b, _)| offered[a].0.cmp(&offered[b].0));
    if let Some((id, _)) = file_entries.first() {
        emit(
            json!({"event":"outgoing_accepted","transferId":transfer_id,"name":offered[*id].0,"count":file_entries.len(),"total":total}),
        );
    }
    for (file_id, token) in file_entries {
        let path = sources.get(file_id.as_str());
        let (file_name, size) = &offered[file_id];
        let text_bytes = if path.is_some() {
            None
        } else {
            let body = text_source
                .as_ref()
                .filter(|(id, _)| id == file_id.as_str())
                .map(|(_, b)| b.as_str())
                .ok_or_else(|| anyhow!("prepared text payload mismatch"))?;
            Some(body.as_bytes().to_vec())
        };
        let file = if let Some(source) = path {
            match source.reopen().await {
                Ok(file) => Some(file),
                Err(error) => {
                    let _ = client.cancel(&target, &prepared.session_id).await;
                    return Err(error);
                }
            }
        } else {
            None
        };
        let base = completed;
        let alias = target.alias.clone();
        let id = transfer_id.clone();
        let current_name = file_name.clone();
        // Emit an immediate event when starting each file so the UI updates
        // the active file name without waiting for the progress throttle window.
        emit(
            json!({"event":"outgoing_progress","transferId":id,"name":current_name,"bytes":base,"total":total,"target":alias}),
        );
        let last_emit = Arc::new(Mutex::new(Instant::now()));
        let progress_clock = last_emit.clone();
        let progress_name = current_name.clone();
        let progress = Some(Box::new(move |sent, _, _| {
            let mut last = progress_clock.lock().unwrap();
            if base + sent < total && last.elapsed() < Duration::from_millis(75) {
                return;
            }
            *last = Instant::now();
            emit(
                json!({"event":"outgoing_progress","transferId":id,"name":progress_name,"bytes":base+sent,"total":total,"target":alias}),
            );
        }) as ProgressCallback);
        let upload: Pin<Box<dyn Future<Output = localsend_rs::error::Result<()>> + Send + '_>> =
            if let Some(file) = file {
                Box::pin(client.upload_open_file(
                    &target,
                    &prepared.session_id,
                    file_id,
                    token,
                    file,
                    progress,
                    None,
                ))
            } else {
                Box::pin(client.upload_bytes(
                    &target,
                    &prepared.session_id,
                    file_id,
                    token,
                    text_bytes.unwrap_or_default(),
                    progress,
                ))
            };
        let (result, cancelled) = tokio::select! {
            result = upload => (result.map_err(anyhow::Error::from), false),
            _ = &mut cancel_rx => { let _ = client.cancel(&target,&prepared.session_id).await; emit(json!({"event":"outgoing_cancelled","transferId":transfer_id})); (Ok(()), true) }
        };
        result?;
        if cancelled {
            return Ok(SendPayloadOutcome::Finished);
        }
        completed += size;
    }
    emit(json!({"event":"outgoing_done","transferId":transfer_id,"target":target.alias}));
    Ok(SendPayloadOutcome::Finished)
}

fn is_nearby_partial_name(name: &str) -> bool {
    name.strip_prefix(".nearby-")
        .and_then(|s| s.strip_suffix(".part"))
        .is_some_and(|id| {
            id.len() == 32
                && id
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                && id.as_bytes()[12] == b'4'
                && matches!(id.as_bytes()[16], b'8' | b'9' | b'a' | b'b')
        })
}

async fn cleanup_stale_partial_files(directory: &Path, minimum_age: Duration) -> Result<usize> {
    let mut entries = tokio::fs::read_dir(directory).await?;
    let mut removed = 0;
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !is_nearby_partial_name(name) || !entry.file_type().await?.is_file() {
            continue;
        }

        use std::os::fd::AsRawFd;
        let Ok(file) = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(entry.path())
        else {
            continue;
        };
        if file.try_lock().is_err() {
            continue;
        }
        let mut marker = 0u8;
        // SAFETY: marker holds one writable byte, the fd is owned by file.
        let marked = unsafe {
            libc::fgetxattr(
                file.as_raw_fd(),
                c"user.nearby.partial".as_ptr(),
                (&mut marker as *mut u8).cast(),
                1,
            )
        };
        let Ok(meta) = file.metadata() else { continue };
        if marked != 1
            || marker != b'1'
            || !meta.is_file()
            || meta.nlink() != 1
            || !meta
                .modified()
                .and_then(|time| time.elapsed().map_err(io::Error::other))
                .is_ok_and(|age| age >= minimum_age)
            || !entry
                .metadata()
                .await
                .is_ok_and(|m| m.ino() == meta.ino() && m.dev() == meta.dev())
        {
            continue;
        }
        if tokio::fs::remove_file(entry.path()).await.is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

fn resolve_device_alias() -> String {
    resolve_device_alias_from(std::env::var("HOSTNAME").ok(), || {
        std::fs::read_to_string("/proc/sys/kernel/hostname")
            .or_else(|_| std::fs::read_to_string("/etc/hostname"))
            .ok()
    })
}

fn resolve_device_alias_from<F>(env_hostname: Option<String>, read_sys_hostname: F) -> String
where
    F: FnOnce() -> Option<String>,
{
    if let Some(name) = env_hostname
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return name;
    }
    if let Some(name) = read_sys_hostname()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return name;
    }
    "Omarchy".into()
}

async fn update_incoming_pin(
    server: &mut LocalSendServer,
    settings_path: &Path,
    current: &mut settings::Settings,
    pin: Option<String>,
) -> Result<()> {
    let next = settings::updated(current, pin)?;
    let previous = current.clone();
    settings::save(settings_path, &next)?;
    if let Err(live_error) = server.set_pin(next.incoming_pin.clone()).await {
        if let Err(rollback_error) = settings::save(settings_path, &previous) {
            return Err(anyhow!(
                "could not apply live PIN state ({live_error}); could not restore persisted PIN state: {rollback_error:#}"
            ));
        }
        return Err(live_error.into());
    }
    *current = next;
    Ok(())
}

fn configure_receiver_pin(
    builder: LocalSendServerBuilder,
    receiver_settings: &settings::Settings,
) -> LocalSendServerBuilder {
    match receiver_settings.incoming_pin.as_deref() {
        Some(pin) => builder.pin(pin.to_string()),
        None => builder,
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--version")) {
        println!("omarchy-nearby-helper {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let home = PathBuf::from(std::env::var("HOME").context("HOME is not set")?);
    let state_dir = settings::state_dir(&home);
    let settings_path = state_dir.join("settings.json");
    let mut receiver_settings = match settings::load(&settings_path) {
        Ok(settings) => settings,
        Err(error) => {
            emit(json!({
                "event": "startup_failed",
                "code": "receiver_security_settings_invalid",
            }));
            let _ = std::io::stdout().flush();
            return Err(error.context("receiver security settings unavailable"));
        }
    };
    let download_dir = downloads::download_dir(&home);
    tokio::fs::create_dir_all(&download_dir)
        .await
        .context("download destination unavailable")?;
    let canonical_download = tokio::fs::canonicalize(&download_dir)
        .await
        .context("download destination unavailable")?;
    match cleanup_stale_partial_files(&canonical_download, STALE_PARTIAL_AGE).await {
        Ok(removed) if removed > 0 => eprintln!("removed {removed} stale Nearby partial files"),
        Ok(_) => {}
        Err(error) => eprintln!("could not clean stale Nearby partial files: {error}"),
    }
    let alias = resolve_device_alias();
    let certificate = identity::load_or_create(&state_dir).context("TLS identity unavailable")?;
    let mut builder = LocalSendServer::builder()
        .alias(alias)
        .port(NEARBY_PORT)
        .save_dir(&canonical_download)
        .protocol(Protocol::Https)
        .tls_certificate(certificate.clone())
        .auto_accept(false);
    builder = configure_receiver_pin(builder, &receiver_settings);
    let started = builder.build().await;
    let (mut server, mut events) = match started {
        Ok(started) => started,
        Err(error) => {
            let error = anyhow::Error::new(error);
            // A taken port is the one startup failure with an obvious remedy,
            // so it is worth saying out loud. Reinstalling the plugin, which a
            // generic failure used to suggest, never frees it.
            if let Some(event) = startup_failure_event(&error) {
                emit(event);
                if let Err(flush_error) = std::io::stdout().flush() {
                    eprintln!("could not flush startup failure event: {flush_error}");
                }
                return Err(error.context(format!(
                    "receiver could not start: port {NEARBY_PORT} is already in use by another LocalSend receiver"
                )));
            }
            return Err(error.context("receiver could not start"));
        }
    };
    let identity = server.device().clone();
    let registry = Arc::new(Mutex::new(HashMap::<String, Peer>::new()));
    let gate = Arc::new(Mutex::new(PeerGate::new(Instant::now())));
    let (peer_tx, mut peer_rx) = mpsc::unbounded_channel::<DeviceInfo>();
    let mut passive =
        MulticastDiscovery::new_with_device_and_tls_identity(identity.clone(), certificate.clone());
    let passive_tx = peer_tx.clone();
    passive.on_discovered(move |device| {
        let _ = passive_tx.send(device);
    });
    passive
        .start()
        .await
        .context("passive receiver discovery could not start")?;
    emit(
        json!({"event":"ready","helperVersion":env!("CARGO_PKG_VERSION"),"alias":identity.alias,"directory":canonical_download,"port":server.port(),"fingerprint":identity.fingerprint}),
    );
    emit(json!({"event":"incoming_pin_state","enabled":receiver_settings.incoming_pin.is_some()}));
    let pending = Arc::new(Mutex::new(HashMap::<String, PendingRequest>::new()));
    let pending_events = pending.clone();
    let peer_events = peer_tx.clone();
    // A receive cancelled here leaves nothing behind. The receiver publishes a
    // file and reports it under the lock a cancel needs, so every saved file
    // is reported before SessionCancelled.
    let discard_requests = Arc::new(Mutex::new(HashSet::<String>::new()));
    let discard_events = discard_requests.clone();
    let save_dir = canonical_download.clone();
    let mut received = received::ReceivedFiles::new(save_dir.clone());
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            match event {
                ServerEvent::PeerRegistered(device) => {
                    let _ = peer_events.send(device);
                }
                ServerEvent::TransferRequest(request) => {
                    let id = request.request_id().to_string();
                    let sender = remote_name(&request.sender().alias, 128);
                    let mut files: Vec<Value> = request.files().values().map(|f| json!({"id":f.id,"name":remote_name(&f.file_name, 255),"size":f.size,"type":valid_remote_text(&f.file_type,128),"preview":f.preview.as_deref().filter(|v|v.len()<=MAX_TEXT_BYTES).map(|v|valid_remote_text(v,4096))})).collect();
                    files.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
                    let total = offered_bytes(request.files().values().map(|f| f.size));
                    pending_events.lock().unwrap().insert(id.clone(), request);
                    emit(
                        json!({"event":"incoming_request","requestId":id,"sender":sender,"files":files,"total":total}),
                    );
                }
                ServerEvent::TransferAccepted {
                    request_id,
                    session_id,
                } => {
                    emit(
                        json!({"event":"incoming_accepted","requestId":request_id,"sessionId":session_id}),
                    );
                }
                ServerEvent::TransferRequestExpired { request_id } => {
                    pending_events.lock().unwrap().remove(&request_id);
                    emit(json!({"event":"incoming_expired","requestId":request_id}));
                }
                ServerEvent::TextReceived {
                    session_id,
                    text,
                    sender_alias,
                } => emit(
                    json!({"event":"incoming_text","sessionId":session_id,"sender":remote_name(&sender_alias, 128),"text":valid_remote_text(&text,1_048_576)}),
                ),
                ServerEvent::FileReceiveProgress {
                    session_id,
                    file_name,
                    sender_alias,
                    bytes_received,
                    total_bytes,
                    file_count,
                    ..
                } => {
                    emit(
                        json!({"event":"incoming_progress","sessionId":session_id,"name":remote_name(&file_name, 255),"sender":remote_name(&sender_alias, 128),"bytes":bytes_received,"total":total_bytes,"count":file_count}),
                    );
                }
                ServerEvent::ReceivePathCreated {
                    session_id,
                    path,
                    metadata,
                } => {
                    received.record(session_id.as_str(), path, &metadata);
                }
                ServerEvent::FileReceived {
                    session_id,
                    path,
                    file_name,
                    sender_alias,
                    size,
                    ..
                } => {
                    emit(
                        json!({"event":"file_received","sessionId":session_id,"path":path,"name":remote_name(&file_name, 255),"sender":remote_name(&sender_alias, 128),"size":size}),
                    );
                }
                ServerEvent::SessionCompleted { session_id } => {
                    received.finish(session_id.as_str());
                    emit(json!({"event":"incoming_done","sessionId":session_id}))
                }
                ServerEvent::SessionCancelled { session_id } => {
                    let files = received.finish(session_id.as_str());
                    if discard_events.lock().unwrap().remove(session_id.as_str()) {
                        let save_dir = save_dir.clone();
                        let cleanup = tokio::task::spawn_blocking(move || {
                            received::discard(&save_dir, files)
                        });
                        if let Err(error) = cleanup.await {
                            eprintln!("could not clean up a cancelled receive: {error}");
                        }
                    }
                    emit(json!({"event":"incoming_cancelled","sessionId":session_id}))
                }
                ServerEvent::SessionFailed {
                    session_id,
                    message,
                } => {
                    received.finish(session_id.as_str());
                    emit(
                        json!({"event":"incoming_failed","sessionId":session_id,"code":receive_failure_code(&message),"message":message}),
                    );
                }
                _ => {}
            }
        }
    });
    let mut lines =
        BoundedLineReader::new(BufReader::new(tokio::io::stdin()), MAX_COMMAND_LINE_BYTES);
    let mut discovery: Option<DiscoveryControl> = None;
    let mut outgoing: Option<OutgoingControl> = None;
    let (out_done_tx, mut out_done_rx) = mpsc::unbounded_channel::<OutgoingDone>();
    let mut expiry = tokio::time::interval(Duration::from_secs(5));
    let mut peer_flush = tokio::time::interval(PEER_FLUSH_INTERVAL);
    loop {
        tokio::select! {
            _ = expiry.tick() => {
                let mut peers=registry.lock().unwrap();
                if expire_peers(&mut peers) && discovery.is_some() {
                    let devices: Vec<_> = peers.values().map(|p|event_device(&p.device)).collect();
                    drop(peers);
                    emit(json!({"event":"peer_snapshot","devices":devices}));
                }
            }
            _ = peer_flush.tick() => if gate.lock().unwrap().take_pending_snapshot() {
                emit(json!({"event":"peer_snapshot","devices":expire_and_snapshot(&registry)}));
            },
            Some(device) = peer_rx.recv() => {
                let ip = device.ip.clone();
                if record_peer(&registry,&gate,device) == PeerUpdate::Published
                    && let Some(control) = discovery.as_ref()
                {
                    eprintln!(
                        "peer discovered via multicast: +{} ms ({})",
                        control.started.elapsed().as_millis(),
                        ip.as_deref().unwrap_or("unknown")
                    );
                }
            },
            Some(done) = out_done_rx.recv() => if outgoing.as_ref().is_some_and(|o|o.id==done.id) {
                outgoing=None;
                if let Some(event)=done.event { emit(event); }
            },
            line = lines.next_line() => {
                let Some(line)=line? else {break};
                let CommandLine::Line(line)=line else {emit(json!({"event":"error","code":"command_too_long","message":"Backend command exceeds 2 MiB limit"}));continue;};
                let command: Command = match serde_json::from_slice(&line) { Ok(v)=>v, Err(_)=>{emit(json!({"event":"error","code":"invalid_command","message":"Invalid backend command"}));continue;} };
                match command {
                    Command::DiscoveryStart { force_full } => {
                        if force_full && let Some(control)=discovery.take(){let _=control.stop.send(());}
                        if discovery.is_none() { discovery=Some(start_active_discovery(passive.clone(),identity.clone(),certificate.clone(),registry.clone(),gate.clone(),force_full).await); }
                    },
                    Command::DiscoveryStop => if let Some(control)=discovery.take(){
                        let _=control.stop.send(());
                        emit(json!({"event":"discovery_stopped"}));
                    },
                    Command::Accept { request_id } => { let ok=pending.lock().unwrap().remove(&request_id).is_some_and(|req|req.accept_tracked()); if !ok { emit(json!({"event":"incoming_expired","requestId":request_id})); } },
                    Command::Decline { request_id } => { let ok=pending.lock().unwrap().remove(&request_id).is_some_and(|req|req.decline()); emit(if ok {json!({"event":"incoming_declined","requestId":request_id})} else {json!({"event":"incoming_expired","requestId":request_id})}); },
                    Command::SendFiles { transfer_id,device,paths,pin } => {
                        if outgoing.is_some(){emit(json!({"event":"outgoing_failed","transferId":transfer_id,"code":"busy","message":"Another transfer is already active"}));continue;}
                        if !valid_outgoing_pin(pin.as_deref()){emit(json!({"event":"outgoing_failed","transferId":transfer_id,"code":"invalid_pin","message":"Invalid receiver PIN"}));continue;}
                        let (tx,rx)=oneshot::channel(); outgoing=Some(OutgoingControl{id:transfer_id.clone(),cancel:tx});
                        let (identity,certificate,done)=(identity.clone(),certificate.clone(),out_done_tx.clone()); tokio::spawn(async move {
                            let event=match send_payload(transfer_id.clone(),identity,certificate,device,paths,None,pin,rx).await {
                                Ok(SendPayloadOutcome::Finished)=>None,
                                Ok(SendPayloadOutcome::PinRequired)=>Some(json!({"event":"outgoing_pin_required","transferId":transfer_id})),
                                Ok(SendPayloadOutcome::InvalidPin)=>Some(json!({"event":"outgoing_invalid_pin","transferId":transfer_id})),
                                Err(error)=>{let (code,message)=classify_error(&error);Some(json!({"event":"outgoing_failed","transferId":transfer_id,"code":code,"message":message}))},
                            };
                            let _=done.send(OutgoingDone{id:transfer_id,event});
                        });
                    }
                    Command::SendText { transfer_id,device,text,pin } => {
                        if outgoing.is_some(){emit(json!({"event":"outgoing_failed","transferId":transfer_id,"code":"busy","message":"Another transfer is already active"}));continue;}
                        if !outgoing_text_within_limit(&text){emit(json!({"event":"outgoing_failed","transferId":transfer_id,"code":"text_too_large","message":"Text is too large (maximum 1 MiB)"}));continue;}
                        if !valid_outgoing_pin(pin.as_deref()){emit(json!({"event":"outgoing_failed","transferId":transfer_id,"code":"invalid_pin","message":"Invalid receiver PIN"}));continue;}
                        let (tx,rx)=oneshot::channel(); outgoing=Some(OutgoingControl{id:transfer_id.clone(),cancel:tx});
                        let (identity,certificate,done)=(identity.clone(),certificate.clone(),out_done_tx.clone()); tokio::spawn(async move {
                            let event=match send_payload(transfer_id.clone(),identity,certificate,device,vec![],Some(text),pin,rx).await {
                                Ok(SendPayloadOutcome::Finished)=>None,
                                Ok(SendPayloadOutcome::PinRequired)=>Some(json!({"event":"outgoing_pin_required","transferId":transfer_id})),
                                Ok(SendPayloadOutcome::InvalidPin)=>Some(json!({"event":"outgoing_invalid_pin","transferId":transfer_id})),
                                Err(error)=>{let (code,message)=classify_error(&error);Some(json!({"event":"outgoing_failed","transferId":transfer_id,"code":code,"message":message}))},
                            };
                            let _=done.send(OutgoingDone{id:transfer_id,event});
                        });
                    }
                    Command::CancelOutgoing { transfer_id } => if outgoing.as_ref().is_some_and(|o|o.id==transfer_id) && let Some(control)=outgoing.take(){let _=control.cancel.send(());},
                    Command::CancelIncoming { session_id } => { discard_requests.lock().unwrap().insert(session_id.clone()); if !server.cancel_session(&session_id).await { discard_requests.lock().unwrap().remove(&session_id); } },
                    Command::SetIncomingPin { pin } => {
                        match update_incoming_pin(&mut server,&settings_path,&mut receiver_settings,Some(pin)).await {
                            Ok(())=>emit(json!({"event":"incoming_pin_state","enabled":true})),
                            Err(_)=>emit(json!({"event":"incoming_pin_update_failed","code":"pin_update_failed","message":"Unable to update incoming PIN"})),
                        }
                    },
                    Command::DisableIncomingPin => {
                        match update_incoming_pin(&mut server,&settings_path,&mut receiver_settings,None).await {
                            Ok(())=>emit(json!({"event":"incoming_pin_state","enabled":false})),
                            Err(_)=>emit(json!({"event":"incoming_pin_update_failed","code":"pin_update_failed","message":"Unable to update incoming PIN"})),
                        }
                    },
                    Command::Shutdown => break,
                }
            }
        }
    }
    if let Some(control) = discovery.take() {
        let _ = control.stop.send(());
    }
    if let Some(control) = outgoing.take() {
        let _ = control.cancel.send(());
    }
    passive.stop();
    drop(server);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use localsend_rs::crypto::generate_tls_certificate;

    #[test]
    fn device_alias_prefers_environment_hostname() {
        let alias = resolve_device_alias_from(Some("custom-host".to_string()), || {
            Some("system-host".to_string())
        });
        assert_eq!(alias, "custom-host");
    }

    #[test]
    fn device_alias_falls_back_to_system_hostname() {
        let alias = resolve_device_alias_from(None, || Some("system-host\n".to_string()));
        assert_eq!(alias, "system-host");

        let empty_env =
            resolve_device_alias_from(Some("   ".to_string()), || Some("system-host".to_string()));
        assert_eq!(empty_env, "system-host");
    }

    #[test]
    fn device_alias_falls_back_to_omarchy_when_unresolved() {
        let alias = resolve_device_alias_from(None, || None);
        assert_eq!(alias, "Omarchy");

        let whitespace =
            resolve_device_alias_from(Some("".to_string()), || Some("   \n".to_string()));
        assert_eq!(whitespace, "Omarchy");
    }

    #[test]
    fn port_in_use_is_recognized_through_the_error_chain() {
        // The bind failure reaches us wrapped, the way LocalSendServer::build
        // reports it, so detection has to search past the outermost error.
        let bind = std::io::Error::new(std::io::ErrorKind::AddrInUse, "Address already in use");
        let wrapped = anyhow::Error::new(bind).context("IO error");
        assert!(caused_by_port_in_use(&wrapped));
    }

    #[test]
    fn other_failures_are_not_reported_as_a_port_conflict() {
        let denied = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        let wrapped = anyhow::Error::new(denied).context("IO error");
        assert!(!caused_by_port_in_use(&wrapped));
        assert!(!caused_by_port_in_use(&anyhow!("TLS identity unavailable")));
    }

    #[test]
    fn port_in_use_has_a_structured_startup_failure_event() {
        let bind = std::io::Error::new(std::io::ErrorKind::AddrInUse, "localized message");
        let wrapped = anyhow::Error::new(bind).context("receiver could not start");
        assert_eq!(
            startup_failure_event(&wrapped),
            Some(json!({
                "event": "startup_failed",
                "code": "receiver_port_in_use",
                "port": 53317,
            }))
        );
    }

    #[test]
    fn generic_startup_failure_has_no_port_event() {
        let denied = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        let wrapped = anyhow::Error::new(denied).context("receiver could not start");
        assert_eq!(startup_failure_event(&wrapped), None);
    }

    #[test]
    fn outgoing_pin_validation_accepts_general_text_with_a_defensive_byte_limit() {
        assert!(valid_outgoing_pin(None));
        assert!(valid_outgoing_pin(Some("a+b & # % contraseña")));
        assert!(!valid_outgoing_pin(Some("")));
        assert!(valid_outgoing_pin(Some(
            &"x".repeat(MAX_OUTGOING_PIN_BYTES)
        )));
        assert!(!valid_outgoing_pin(Some(
            &"x".repeat(MAX_OUTGOING_PIN_BYTES + 1)
        )));
        assert!(!valid_outgoing_pin(Some(
            &"ñ".repeat(MAX_OUTGOING_PIN_BYTES / 2 + 1)
        )));
    }

    #[test]
    fn outgoing_text_limit_counts_utf8_bytes() {
        assert!(outgoing_text_within_limit(&"x".repeat(MAX_TEXT_BYTES)));
        assert!(!outgoing_text_within_limit(&"x".repeat(MAX_TEXT_BYTES + 1)));
        assert!(outgoing_text_within_limit(&"ñ".repeat(MAX_TEXT_BYTES / 2)));
        assert!(!outgoing_text_within_limit(
            &"ñ".repeat(MAX_TEXT_BYTES / 2 + 1)
        ));
    }

    #[tokio::test]
    async fn bounded_command_reader_accepts_the_limit_and_recovers_after_rejection() {
        let mut input = vec![b' '; MAX_COMMAND_LINE_BYTES];
        input.push(b'\n');
        input.extend(std::iter::repeat_n(b'x', MAX_COMMAND_LINE_BYTES + 1));
        input.push(b'\n');
        input.extend_from_slice(b"{\"command\":\"shutdown\"}\n");
        let mut reader =
            BoundedLineReader::new(BufReader::new(input.as_slice()), MAX_COMMAND_LINE_BYTES);

        assert!(matches!(
            reader.next_line().await.unwrap(),
            Some(CommandLine::Line(line)) if line.len() == MAX_COMMAND_LINE_BYTES
        ));
        assert_eq!(
            reader.next_line().await.unwrap(),
            Some(CommandLine::TooLong)
        );
        let Some(CommandLine::Line(line)) = reader.next_line().await.unwrap() else {
            panic!("reader did not recover after an oversized command");
        };
        assert!(matches!(
            serde_json::from_slice::<Command>(&line).unwrap(),
            Command::Shutdown
        ));
        assert_eq!(reader.next_line().await.unwrap(), None);
    }

    fn test_gate() -> Arc<Mutex<PeerGate>> {
        Arc::new(Mutex::new(PeerGate::new(Instant::now())))
    }

    fn peer(fingerprint: &str, protocol: Protocol, ip: &str) -> DeviceInfo {
        let mut device = DeviceInfo::new("Phone".into(), 53317, protocol);
        device.fingerprint = fingerprint.into();
        device.ip = Some(ip.into());
        device
    }

    #[test]
    fn repeated_announcements_of_an_unchanged_peer_publish_once() {
        let (registry, gate) = (Arc::new(Mutex::new(HashMap::new())), test_gate());
        let device = peer("phone", Protocol::Https, "192.168.1.20");
        assert_eq!(
            record_peer(&registry, &gate, device.clone()),
            PeerUpdate::Published
        );
        for _ in 0..1_000 {
            assert_eq!(
                record_peer(&registry, &gate, device.clone()),
                PeerUpdate::Refreshed,
                "an unchanged peer must not be re-sent to the shell"
            );
        }
        let mut renamed = device;
        renamed.alias = "Renamed".into();
        assert_eq!(
            record_peer(&registry, &gate, renamed),
            PeerUpdate::Published
        );
    }

    #[test]
    fn a_flood_of_new_identities_is_coalesced_into_snapshots() {
        let (registry, gate) = (Arc::new(Mutex::new(HashMap::new())), test_gate());
        let published = (0..1_000)
            .map(|index| {
                record_peer(
                    &registry,
                    &gate,
                    peer(&format!("flood-{index}"), Protocol::Http, "192.168.1.66"),
                )
            })
            .filter(|update| *update == PeerUpdate::Published)
            .count();
        assert!(
            published <= PEER_EVENT_BURST as usize + 1,
            "1000 new identities published {published} frontend events"
        );
        assert!(gate.lock().unwrap().take_pending_snapshot());
        assert!(
            !gate.lock().unwrap().take_pending_snapshot(),
            "one snapshot covers every deferred update"
        );
        assert_eq!(registry.lock().unwrap().len(), MAX_PEERS);
    }

    #[test]
    fn peer_event_budget_refills_over_time() {
        let start = Instant::now();
        let mut gate = PeerGate::new(start);
        for _ in 0..PEER_EVENT_BURST as usize {
            assert!(gate.take_event(start));
        }
        assert!(!gate.take_event(start));
        assert!(gate.take_event(start + Duration::from_millis(100)));
        assert!(!gate.take_event(start + Duration::from_millis(100)));
    }

    #[test]
    fn plain_http_cannot_take_over_a_known_https_fingerprint() {
        let (registry, gate) = (Arc::new(Mutex::new(HashMap::new())), test_gate());
        record_peer(
            &registry,
            &gate,
            peer("phone", Protocol::Https, "192.168.1.20"),
        );
        assert_eq!(
            record_peer(
                &registry,
                &gate,
                peer("phone", Protocol::Http, "192.168.1.66")
            ),
            PeerUpdate::Rejected,
            "an HTTP claim would send files unencrypted to an unauthenticated address"
        );
        let stored = registry.lock().unwrap()["phone"].device.clone();
        assert_eq!(stored.protocol, Protocol::Https);
        assert_eq!(stored.ip.as_deref(), Some("192.168.1.20"));

        // The identity stays protected after the peer itself has expired.
        registry.lock().unwrap().clear();
        assert_eq!(
            record_peer(
                &registry,
                &gate,
                peer("phone", Protocol::Http, "192.168.1.66")
            ),
            PeerUpdate::Rejected
        );

        // HTTPS from a new address is still the same pinned identity.
        assert_eq!(
            record_peer(
                &registry,
                &gate,
                peer("phone", Protocol::Https, "192.168.1.21")
            ),
            PeerUpdate::Published
        );
    }

    #[test]
    fn an_http_peer_can_be_upgraded_to_https() {
        let (registry, gate) = (Arc::new(Mutex::new(HashMap::new())), test_gate());
        record_peer(
            &registry,
            &gate,
            peer("laptop", Protocol::Http, "192.168.1.30"),
        );
        assert_eq!(
            record_peer(
                &registry,
                &gate,
                peer("laptop", Protocol::Https, "192.168.1.30")
            ),
            PeerUpdate::Published
        );
        assert_eq!(
            registry.lock().unwrap()["laptop"].device.protocol,
            Protocol::Https
        );
    }

    #[test]
    fn remembered_https_fingerprints_are_bounded() {
        let mut gate = PeerGate::new(Instant::now());
        for index in 0..=MAX_HTTPS_FINGERPRINTS {
            gate.admits(&peer(
                &format!("tls-{index}"),
                Protocol::Https,
                "192.168.1.2",
            ));
        }
        assert_eq!(gate.https_fingerprints.len(), MAX_HTTPS_FINGERPRINTS);
        assert!(gate.admits(&peer("tls-0", Protocol::Http, "192.168.1.2")));
        assert!(!gate.admits(&peer("tls-1", Protocol::Http, "192.168.1.2")));
    }

    #[test]
    fn peer_registry_keeps_valid_and_expires_stale() {
        let d = DeviceInfo::new("Phone".into(), 53317, Protocol::Http);
        let key = d.fingerprint.clone();
        let map = Arc::new(Mutex::new(HashMap::from([(
            key.clone(),
            Peer {
                device: d,
                last_seen: Instant::now(),
            },
        )])));
        assert_eq!(expire_and_snapshot(&map).len(), 1);
        map.lock().unwrap().get_mut(&key).unwrap().last_seen =
            Instant::now() - PEER_TTL - Duration::from_secs(1);
        assert!(expire_and_snapshot(&map).is_empty());
    }

    #[test]
    fn peer_registry_is_bounded_and_evicts_deterministically() {
        let same_last_seen = Instant::now() - Duration::from_secs(1);
        let registry = Arc::new(Mutex::new(HashMap::new()));
        for index in 0..MAX_PEERS {
            let mut device = DeviceInfo::new(format!("Peer {index}"), 53317, Protocol::Http);
            device.fingerprint = format!("peer-{index:03}");
            registry.lock().unwrap().insert(
                device.fingerprint.clone(),
                Peer {
                    device,
                    last_seen: same_last_seen,
                },
            );
        }

        let mut refreshed = DeviceInfo::new("Refreshed".into(), 53317, Protocol::Http);
        refreshed.fingerprint = "peer-001".into();
        record_peer(&registry, &test_gate(), refreshed);
        assert_eq!(registry.lock().unwrap().len(), MAX_PEERS);
        assert!(registry.lock().unwrap().contains_key("peer-000"));

        let mut newcomer = DeviceInfo::new("New peer".into(), 53317, Protocol::Http);
        newcomer.fingerprint = "peer-new".into();
        record_peer(&registry, &test_gate(), newcomer);
        let peers = registry.lock().unwrap();
        assert_eq!(peers.len(), MAX_PEERS);
        assert!(!peers.contains_key("peer-000"));
        assert!(peers.contains_key("peer-001"));
        assert!(peers.contains_key("peer-new"));
    }
    #[tokio::test]
    async fn tracked_receive_reports_only_created_paths_and_can_cancel_before_upload() {
        let save = folder_test_dir();
        std::fs::create_dir(save.join("old")).unwrap();
        let (mut server, mut events) = LocalSendServer::builder()
            .alias("Receiver")
            .port(0)
            .save_dir(&save)
            .protocol(Protocol::Http)
            .auto_accept(false)
            .build()
            .await
            .unwrap();
        let mut target = server.device().clone();
        target.ip = Some("127.0.0.1".into());
        let client = LocalSendClient::new(DeviceInfo::new("Sender".into(), 53317, Protocol::Http));
        for upload in [false, true] {
            let mut files = HashMap::new();
            for name in ["old/new/item", "later"] {
                let id = FileId::new();
                files.insert(
                    id.clone(),
                    FileMetadata {
                        id,
                        file_name: name.into(),
                        size: 1,
                        file_type: "application/octet-stream".into(),
                        sha256: None,
                        preview: None,
                        metadata: None,
                    },
                );
            }
            let id = files
                .values()
                .find(|f| f.file_name.ends_with("item"))
                .unwrap()
                .id
                .clone();
            let accept = async {
                let Some(ServerEvent::TransferRequest(req)) = events.recv().await else {
                    panic!("missing offer")
                };
                let request = req.request_id().to_owned();
                assert!(req.accept_tracked());
                let Some(ServerEvent::TransferAccepted {
                    request_id,
                    session_id: Some(session),
                }) = events.recv().await
                else {
                    panic!("missing session")
                };
                assert_eq!(request_id, request);
                session
            };
            let (response, session) = tokio::time::timeout(Duration::from_secs(5), async {
                tokio::join!(client.prepare_upload(&target, files, None), accept)
            })
            .await
            .unwrap();
            let response = response.unwrap();
            assert_eq!(response.session_id, session);
            if upload {
                client
                    .upload_bytes(&target, &session, &id, &response.files[&id], vec![1], None)
                    .await
                    .unwrap();
                assert!(save.join("old/new/item").exists());
            }
            assert!(server.cancel_session(session.as_str()).await);
            let mut received = received::ReceivedFiles::new(save.clone());
            while let Some(event) = events.recv().await {
                match event {
                    ServerEvent::ReceivePathCreated {
                        session_id,
                        path,
                        metadata,
                    } => received.record(session_id.as_str(), path, &metadata),
                    ServerEvent::SessionCancelled { session_id } => {
                        assert_eq!(session_id, session);
                        break;
                    }
                    _ => {}
                }
            }
            received::discard(&save, received.finish(session.as_str()));
            assert!(save.join("old").is_dir());
            assert!(!save.join("old/new").exists());
        }
        server.stop();
        std::fs::remove_dir_all(save).unwrap();
    }

    #[tokio::test]
    async fn upload_reopens_only_the_selected_file() {
        let dir = folder_test_dir();
        let path = dir.join("item");
        std::fs::write(&path, "original").unwrap();
        let mut files = OutgoingFiles::default();
        files.add_file(path.clone(), "item".into()).unwrap();
        let source = files.sources.values().next().unwrap();
        assert!(source.reopen().await.is_ok());
        std::fs::rename(&path, dir.join("old")).unwrap();
        std::fs::write(&path, "replaced").unwrap();
        assert!(source.reopen().await.is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn partial_cleanup_pattern_is_strict() {
        assert!(!is_nearby_partial_name(".nearby-session-file.part"));
        assert!(!is_nearby_partial_name("nearby-session-file.part"));
        assert!(!is_nearby_partial_name(".nearby-session-file.txt"));
        assert!(!is_nearby_partial_name("notes.part"));
    }

    #[tokio::test]
    async fn folders_transfer_over_http_and_pinned_https_with_nested_collisions() {
        for protocol in [Protocol::Http, Protocol::Https] {
            let dir = folder_test_dir();
            let source = dir.join("chosen");
            let save = dir.join("received");
            std::fs::create_dir_all(source.join("sub")).unwrap();
            std::fs::create_dir(source.join("empty")).unwrap();
            std::fs::create_dir(&save).unwrap();
            std::fs::write(source.join("z.txt"), b"z").unwrap();
            std::fs::write(source.join("sub/b.txt"), b"bb").unwrap();
            std::fs::write(source.join("a.txt"), b"aaa").unwrap();
            let receiver_certificate = generate_tls_certificate().unwrap();
            let (mut server, mut events) = LocalSendServer::builder()
                .alias("Receiver")
                .port(0)
                .save_dir(&save)
                .protocol(protocol)
                .tls_certificate(receiver_certificate.clone())
                .pin("safe")
                .auto_accept(true)
                .build()
                .await
                .unwrap();
            let mut target = server.device().clone();
            target.ip = Some("127.0.0.1".into());
            target.fingerprint = receiver_certificate.fingerprint;
            for round in 0..2 {
                let (cancel_tx, cancel_rx) = oneshot::channel();
                let outcome = tokio::time::timeout(
                    Duration::from_secs(5),
                    send_payload(
                        format!("folder-{round}"),
                        DeviceInfo::new("Sender".into(), 53317, protocol),
                        generate_tls_certificate().unwrap(),
                        target.clone(),
                        vec![source.to_str().unwrap().into()],
                        None,
                        Some("safe".into()),
                        cancel_rx,
                    ),
                )
                .await
                .unwrap()
                .unwrap();
                assert_eq!(outcome, SendPayloadOutcome::Finished);
                drop(cancel_tx);
                let mut names = Vec::new();
                loop {
                    match tokio::time::timeout(Duration::from_secs(2), events.recv())
                        .await
                        .unwrap()
                        .unwrap()
                    {
                        ServerEvent::FileReceived { path, .. } => names.push(
                            path.strip_prefix(&save)
                                .unwrap()
                                .to_str()
                                .unwrap()
                                .to_string(),
                        ),
                        ServerEvent::SessionCompleted { .. } => break,
                        _ => {}
                    }
                }
                let expected = if round == 0 {
                    ["chosen/a.txt", "chosen/sub/b.txt", "chosen/z.txt"]
                } else {
                    [
                        "chosen/a (1).txt",
                        "chosen/sub/b (1).txt",
                        "chosen/z (1).txt",
                    ]
                };
                assert_eq!(names, expected);
            }
            assert_eq!(std::fs::read(save.join("chosen/sub/b.txt")).unwrap(), b"bb");
            assert_eq!(
                std::fs::read(save.join("chosen/sub/b (1).txt")).unwrap(),
                b"bb"
            );
            assert!(!save.join("chosen/empty").exists());
            assert!(std::fs::read_dir(&save).unwrap().all(|entry| {
                !entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".part")
            }));
            server.stop();
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    fn folder_test_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("nearby-folder-tests-{}", FileId::new()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn directory_scan_fails_on_unreadable_folders_and_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = folder_test_dir();
        let missing = dir.join("missing");
        let mut files = OutgoingFiles::default();
        let cancelled = AtomicBool::new(false);
        assert!(collect_directory_files(&missing, "folder", 1, &mut files, &cancelled).is_err());
        let sub = dir.join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o000)).unwrap();
        let result = collect_directory_files(&dir, "folder", 1, &mut files, &cancelled);
        std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(
            result.is_err(),
            "an unreadable folder must not silently disappear"
        );
        let file = dir.join("secret");
        std::fs::write(&file, b"secret").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
        let result = collect_directory_files(&dir, "folder", 1, &mut files, &cancelled);
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(
            result.is_err(),
            "unreadable files must fail during preparation"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn directory_scan_rejects_hidden_names_non_utf8_and_special_files() {
        use std::os::unix::ffi::OsStringExt;
        let dir = folder_test_dir();
        for name in [
            std::ffi::OsString::from(".hidden"),
            std::ffi::OsString::from_vec(vec![0xff]),
        ] {
            let path = dir.join(name);
            std::fs::write(&path, b"data").unwrap();
            assert!(
                collect_outgoing_files(vec![dir.to_str().unwrap().into()], &AtomicBool::new(false))
                    .is_err()
            );
            std::fs::remove_file(path).unwrap();
        }
        let fifo = dir.join("fifo");
        let raw = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(raw.as_ptr(), 0o600) }, 0);
        assert!(
            collect_outgoing_files(vec![dir.to_str().unwrap().into()], &AtomicBool::new(false))
                .is_err()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn directory_scan_obeys_depth_and_cancellation() {
        let dir = folder_test_dir();
        let mut files = OutgoingFiles::default();
        let cancelled = AtomicBool::new(false);
        assert!(collect_directory_files(&dir, "folder", 33, &mut files, &cancelled).is_err());
        cancelled.store(true, Ordering::Relaxed);
        assert!(collect_directory_files(&dir, "folder", 1, &mut files, &cancelled).is_err());
        let flag = Arc::new(AtomicBool::new(false));
        drop(ScanCancellation(flag.clone()));
        assert!(flag.load(Ordering::Relaxed));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn explicit_top_level_directory_link_keeps_its_selected_name() {
        let dir = folder_test_dir();
        let real = dir.join("real");
        std::fs::create_dir(&real).unwrap();
        std::fs::write(real.join("a"), b"x").unwrap();
        let link = dir.join("chosen");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let files =
            collect_outgoing_files(vec![link.to_str().unwrap().into()], &AtomicBool::new(false))
                .unwrap();
        assert_eq!(
            files.metadata.values().next().unwrap().file_name,
            "chosen/a"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn accumulation_stops_at_the_serialized_offer_budget() {
        let dir = folder_test_dir();
        let path = dir.join("a");
        std::fs::write(&path, b"x").unwrap();
        let mut files = OutgoingFiles::default();
        // Quotes expand in JSON, so a budget based on path length alone would
        // permit an offer that the receiver's body limit rejects.
        let name = "\"".repeat(250);
        let mut rejected = false;
        for _ in 0..MAX_TRANSFER_FILES {
            if files.add_file(path.clone(), name.clone()).is_err() {
                rejected = true;
                break;
            }
        }
        assert!(rejected);
        assert!(files.metadata.len() < MAX_TRANSFER_FILES);
        assert!(files.offer_size.0 <= MAX_PREPARE_BODY_BYTES);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn file_count_limit_applies_to_regular_files_too() {
        let dir = folder_test_dir();
        let path = dir.join("a");
        std::fs::write(&path, b"x").unwrap();
        let mut files = OutgoingFiles::default();
        for _ in 0..MAX_TRANSFER_FILES {
            files.add_file(path.clone(), "a".into()).unwrap();
        }
        assert!(files.add_file(path, "a".into()).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn offer_budget_counts_json_escaping_and_the_identity_envelope() {
        let mut writer = OfferSize::default();
        writer
            .write_all(&vec![b'x'; MAX_PREPARE_BODY_BYTES])
            .unwrap();
        assert!(writer.write_all(b"x").is_err());
        assert_eq!(writer.0, MAX_PREPARE_BODY_BYTES);
        let mut writer = OfferSize::default();
        assert!(serde_json::to_writer(&mut writer, &"\0".repeat(MAX_TEXT_BYTES)).is_err());
        assert!(writer.0 <= MAX_PREPARE_BODY_BYTES);
        let mut identity = DeviceInfo::new("Sender".into(), 53317, Protocol::Http);
        identity.alias = "x".repeat(MAX_PREPARE_BODY_BYTES);
        assert!(check_offer_size(&identity, &HashMap::new()).is_err());
    }

    #[test]
    fn collect_directory_files_recursively_gathers_files() {
        let dir = std::env::temp_dir().join(format!(
            "omarchy-nearby-collect-test-{}",
            FileId::new().as_str()
        ));
        let sub = dir.join("sub");
        let deep = sub.join("deep");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(dir.join("root.txt"), b"root").unwrap();
        std::fs::write(sub.join("sub.txt"), b"sub").unwrap();
        std::fs::write(deep.join("deep.txt"), b"deep").unwrap();

        let mut files = OutgoingFiles::default();
        collect_directory_files(&dir, "my_folder", 1, &mut files, &AtomicBool::new(false)).unwrap();

        assert_eq!(files.metadata.len(), 3);
        assert_eq!(files.sources.len(), 3);
        let names: Vec<String> = files
            .metadata
            .values()
            .map(|m| m.file_name.clone())
            .collect();
        assert!(names.contains(&"my_folder/root.txt".to_string()));
        assert!(names.contains(&"my_folder/sub/sub.txt".to_string()));
        assert!(names.contains(&"my_folder/sub/deep/deep.txt".to_string()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_directory_files_skips_symlinks() {
        let dir = std::env::temp_dir().join(format!(
            "omarchy-nearby-symlink-test-{}",
            FileId::new().as_str()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("real.txt"), b"real").unwrap();

        let outside =
            std::env::temp_dir().join(format!("omarchy-nearby-outside-{}", FileId::new().as_str()));
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), b"secret").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, dir.join("link_dir")).unwrap();

        let mut files = OutgoingFiles::default();
        collect_directory_files(&dir, "folder", 1, &mut files, &AtomicBool::new(false)).unwrap();

        assert_eq!(files.metadata.len(), 1);
        assert_eq!(
            files.metadata.values().next().unwrap().file_name,
            "folder/real.txt"
        );

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[tokio::test]
    async fn cleanup_removes_only_matching_old_enough_files() {
        let directory = std::env::temp_dir().join(format!(
            "omarchy-nearby-cleanup-test-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        ));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let partial = directory.join(".nearby-4ec15b62b30f4a91b8065da912899a18.part");
        let unrelated = directory.join(".nearby-notes.part");
        tokio::fs::write(&partial, b"partial").await.unwrap();
        tokio::fs::write(&unrelated, b"keep").await.unwrap();
        let other = directory.join(".nearby-4ec15b62b30f4a91b8065da912899a19.part");
        tokio::fs::write(&other, b"keep").await.unwrap();
        use std::os::fd::AsRawFd;
        let f = std::fs::File::open(&partial).unwrap();
        // SAFETY: the live fd and constant buffers outlive the syscall.
        let marked = unsafe {
            libc::fsetxattr(
                f.as_raw_fd(),
                c"user.nearby.partial".as_ptr(),
                b"1".as_ptr().cast(),
                1,
                0,
            )
        } == 0;
        assert_eq!(
            cleanup_stale_partial_files(&directory, STALE_PARTIAL_AGE)
                .await
                .unwrap(),
            0
        );
        f.try_lock().unwrap();
        assert_eq!(
            cleanup_stale_partial_files(&directory, Duration::ZERO)
                .await
                .unwrap(),
            0
        );
        drop(f);
        assert_eq!(
            cleanup_stale_partial_files(&directory, Duration::ZERO)
                .await
                .unwrap(),
            usize::from(marked)
        );
        assert_eq!(partial.exists(), !marked);
        if !marked {
            std::fs::remove_file(partial).unwrap();
        }
        assert!(unrelated.exists());
        std::fs::remove_file(other).unwrap();
        tokio::fs::remove_file(unrelated).await.unwrap();
        tokio::fs::remove_dir(directory).await.unwrap();
    }
    #[test]
    fn outgoing_contract_requires_transfer_id() {
        let raw = r#"{"command":"send_files","transfer_id":"x","device":{"alias":"Phone","version":"2.1","deviceModel":"iPhone","deviceType":"mobile","fingerprint":"abc","port":53317,"protocol":"https","download":false,"ip":"192.0.2.2"},"paths":["/tmp/a"]}"#;
        assert!(
            matches!(serde_json::from_str::<Command>(raw).unwrap(),Command::SendFiles{transfer_id,..} if transfer_id=="x")
        );
    }

    #[test]
    fn outgoing_contract_accepts_optional_pin() {
        let without_pin = r#"{"command":"send_text","transfer_id":"x","device":{"alias":"Phone","version":"2.1","deviceModel":"iPhone","deviceType":"mobile","fingerprint":"abc","port":53317,"protocol":"https","download":false,"ip":"192.0.2.2"},"text":"hello"}"#;
        let with_pin = r#"{"command":"send_text","transfer_id":"x","device":{"alias":"Phone","version":"2.1","deviceModel":"iPhone","deviceType":"mobile","fingerprint":"abc","port":53317,"protocol":"https","download":false,"ip":"192.0.2.2"},"text":"hello","pin":"123456"}"#;
        assert!(matches!(
            serde_json::from_str::<Command>(without_pin).unwrap(),
            Command::SendText { pin: None, .. }
        ));
        assert!(matches!(
            serde_json::from_str::<Command>(with_pin).unwrap(),
            Command::SendText { pin: Some(pin), .. } if pin == "123456"
        ));
    }

    #[test]
    fn incoming_pin_commands_have_distinct_set_and_disable_operations() {
        assert!(matches!(
            serde_json::from_str::<Command>(
                r#"{"command":"set_incoming_pin","pin":"Abc-123"}"#
            )
            .unwrap(),
            Command::SetIncomingPin { pin } if pin == "Abc-123"
        ));
        assert!(matches!(
            serde_json::from_str::<Command>(r#"{"command":"disable_incoming_pin"}"#).unwrap(),
            Command::DisableIncomingPin
        ));
    }

    #[tokio::test]
    async fn incoming_pin_update_persists_and_changes_the_running_server() {
        let directory = std::env::temp_dir().join(format!(
            "omarchy-nearby-live-pin-test-{}-{}",
            std::process::id(),
            FileId::new().as_str()
        ));
        let save_directory = directory.join("downloads");
        tokio::fs::create_dir_all(&save_directory).await.unwrap();
        let settings_path = directory.join("state/settings.json");
        let (mut server, _events) = LocalSendServer::builder()
            .alias("Live PIN")
            .port(0)
            .save_dir(&save_directory)
            .protocol(Protocol::Http)
            .auto_accept(true)
            .build()
            .await
            .unwrap();
        let mut current = settings::Settings::default();
        update_incoming_pin(
            &mut server,
            &settings_path,
            &mut current,
            Some("Safe-1".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(
            settings::load(&settings_path)
                .unwrap()
                .incoming_pin
                .as_deref(),
            Some("Safe-1")
        );

        let mut target = DeviceInfo::new("Live PIN".into(), server.port(), Protocol::Http);
        target.ip = Some("127.0.0.1".into());
        let client = LocalSendClient::new(DeviceInfo::new("Sender".into(), 53317, Protocol::Http));
        assert!(matches!(
            client.prepare_upload(&target, HashMap::new(), None).await,
            Err(LocalSendError::InvalidPin)
        ));
        assert!(
            client
                .prepare_upload(&target, HashMap::new(), Some("Safe-1"))
                .await
                .is_ok()
        );

        update_incoming_pin(&mut server, &settings_path, &mut current, None)
            .await
            .unwrap();
        assert!(
            client
                .prepare_upload(&target, HashMap::new(), None)
                .await
                .is_ok()
        );
        assert!(
            settings::load(&settings_path)
                .unwrap()
                .incoming_pin
                .is_none()
        );

        server.stop();
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn persisted_pin_is_applied_when_the_receiver_is_built() {
        let directory = std::env::temp_dir().join(format!(
            "omarchy-nearby-startup-pin-test-{}-{}",
            std::process::id(),
            FileId::new().as_str()
        ));
        let save_directory = directory.join("downloads");
        tokio::fs::create_dir_all(&save_directory).await.unwrap();
        let settings_path = directory.join("state/settings.json");
        let persisted = settings::updated(
            &settings::Settings::default(),
            Some("Startup-1".to_string()),
        )
        .unwrap();
        settings::save(&settings_path, &persisted).unwrap();
        let loaded = settings::load(&settings_path).unwrap();

        let builder = LocalSendServer::builder()
            .alias("Startup PIN")
            .port(0)
            .save_dir(&save_directory)
            .protocol(Protocol::Http)
            .auto_accept(true);
        let (mut server, _events) = configure_receiver_pin(builder, &loaded)
            .build()
            .await
            .unwrap();
        let mut target = DeviceInfo::new("Startup PIN".into(), server.port(), Protocol::Http);
        target.ip = Some("127.0.0.1".into());
        let client = LocalSendClient::new(DeviceInfo::new("Sender".into(), 53317, Protocol::Http));

        assert!(matches!(
            client.prepare_upload(&target, HashMap::new(), None).await,
            Err(LocalSendError::InvalidPin)
        ));
        assert!(
            client
                .prepare_upload(&target, HashMap::new(), Some("Startup-1"))
                .await
                .is_ok()
        );

        server.stop();
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn persistence_failure_preserves_the_previous_lockout() {
        let directory = std::env::temp_dir().join(format!(
            "omarchy-nearby-pin-rollback-test-{}-{}",
            std::process::id(),
            FileId::new().as_str()
        ));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let blocker = directory.join("not-a-directory");
        tokio::fs::write(&blocker, b"block").await.unwrap();
        let impossible_path = blocker.join("settings.json");
        let save_directory = directory.join("downloads");
        tokio::fs::create_dir_all(&save_directory).await.unwrap();
        let (mut server, _events) = LocalSendServer::builder()
            .alias("Rollback PIN")
            .port(0)
            .save_dir(&save_directory)
            .protocol(Protocol::Http)
            .pin("Old-1")
            .auto_accept(true)
            .build()
            .await
            .unwrap();
        let mut current =
            settings::updated(&settings::Settings::default(), Some("Old-1".to_string())).unwrap();

        let mut target = DeviceInfo::new("Rollback PIN".into(), server.port(), Protocol::Http);
        target.ip = Some("127.0.0.1".into());
        let client = LocalSendClient::new(DeviceInfo::new("Sender".into(), 53317, Protocol::Http));
        for _ in 0..3 {
            assert!(matches!(
                client
                    .prepare_upload(&target, HashMap::new(), Some("wrong"))
                    .await,
                Err(LocalSendError::InvalidPin)
            ));
        }
        assert!(matches!(
            client
                .prepare_upload(&target, HashMap::new(), Some("Old-1"))
                .await,
            Err(LocalSendError::RateLimited)
        ));

        assert!(
            update_incoming_pin(&mut server, &impossible_path, &mut current, None)
                .await
                .is_err()
        );
        assert_eq!(current.incoming_pin.as_deref(), Some("Old-1"));
        assert!(matches!(
            client
                .prepare_upload(&target, HashMap::new(), Some("Old-1"))
                .await,
            Err(LocalSendError::RateLimited)
        ));

        server.stop();
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn persistence_failure_preserves_the_previous_live_pin() {
        let directory = std::env::temp_dir().join(format!(
            "omarchy-nearby-pin-credential-test-{}-{}",
            std::process::id(),
            FileId::new().as_str()
        ));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let blocker = directory.join("not-a-directory");
        tokio::fs::write(&blocker, b"block").await.unwrap();
        let impossible_path = blocker.join("settings.json");
        let save_directory = directory.join("downloads");
        tokio::fs::create_dir_all(&save_directory).await.unwrap();
        let (mut server, _events) = LocalSendServer::builder()
            .alias("Rollback PIN")
            .port(0)
            .save_dir(&save_directory)
            .protocol(Protocol::Http)
            .pin("Old-1")
            .auto_accept(true)
            .build()
            .await
            .unwrap();
        let mut current =
            settings::updated(&settings::Settings::default(), Some("Old-1".to_string())).unwrap();

        assert!(
            update_incoming_pin(
                &mut server,
                &impossible_path,
                &mut current,
                Some("New-1".to_string())
            )
            .await
            .is_err()
        );
        assert_eq!(current.incoming_pin.as_deref(), Some("Old-1"));

        let mut target = DeviceInfo::new("Rollback PIN".into(), server.port(), Protocol::Http);
        target.ip = Some("127.0.0.1".into());
        let client = LocalSendClient::new(DeviceInfo::new("Sender".into(), 53317, Protocol::Http));
        assert!(
            client
                .prepare_upload(&target, HashMap::new(), Some("Old-1"))
                .await
                .is_ok()
        );
        assert!(matches!(
            client
                .prepare_upload(&target, HashMap::new(), Some("New-1"))
                .await,
            Err(LocalSendError::InvalidPin)
        ));

        server.stop();
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[test]
    fn pin_failure_distinguishes_missing_and_invalid_values() {
        assert_eq!(pin_failure_outcome(false), SendPayloadOutcome::PinRequired);
        assert_eq!(pin_failure_outcome(true), SendPayloadOutcome::InvalidPin);
    }

    #[test]
    fn offered_size_cannot_wrap_around_to_look_small() {
        let half = u64::MAX / 2 + 1;
        assert_eq!(offered_bytes([half, half, 1024].into_iter()), u64::MAX);
        assert_eq!(offered_bytes([1, 2, 3].into_iter()), 6);
    }

    #[test]
    fn remote_names_cannot_change_how_they_read() {
        assert_eq!(remote_name("factura\u{202E}fdp.exe", 255), "facturafdp.exe");
        assert_eq!(
            remote_name("a\u{2066}b\u{2069}c\u{200F}d\u{061C}e", 255),
            "abcde"
        );
        assert_eq!(
            remote_name("Bank\nwants\tto\u{2028}send\u{2029}", 255),
            "Bankwantstosend"
        );
        assert_eq!(remote_name("Müller 東京 🎉", 255), "Müller 東京 🎉");
        assert_eq!(remote_name(&"x".repeat(300), 128).chars().count(), 128);
    }

    #[test]
    fn discovered_devices_reach_the_shell_with_safe_bounded_names() {
        let mut device = DeviceInfo::new(
            format!("Pho\u{202E}ne\n{}", "x".repeat(500)),
            53317,
            Protocol::Https,
        );
        device.device_model = Some("Mo\u{202E}del\n".into());
        device.fingerprint = "abc".into();
        let event = event_device(&device);
        let alias = event["alias"].as_str().unwrap();
        assert!(alias.starts_with("Phonexxx"));
        assert_eq!(alias.chars().count(), 128);
        assert_eq!(event["deviceModel"], "Model");
        assert_eq!(event["fingerprint"], "abc", "the identity must stay exact");
    }

    #[test]
    fn incoming_cancel_command_names_its_session() {
        let raw = r#"{"command":"cancel_incoming","session_id":"rx-1"}"#;
        assert!(matches!(
            serde_json::from_str::<Command>(raw).unwrap(),
            Command::CancelIncoming { session_id } if session_id == "rx-1"
        ));
    }

    #[test]
    fn pin_rate_limit_has_a_specific_user_message() {
        let error = anyhow::Error::from(LocalSendError::RateLimited);
        assert_eq!(
            classify_error(&error),
            ("rate_limited", "Too many incorrect PIN attempts")
        );
    }

    #[test]
    fn outgoing_failures_carry_a_code_the_shell_translates() {
        for (cause, code) in [
            ("transfer offer exceeds 2 MiB", "offer_too_large"),
            ("Transfer exceeds 10,000 files", "too_many_files"),
            ("folder exceeds 32 levels", "too_deep"),
            ("Unsafe remote file name", "unsafe_path"),
            ("file name is not valid UTF-8", "invalid_utf8"),
            ("selected folders contain no transferable files", "no_files"),
            ("folder contains an unsupported entry", "unsupported_entry"),
            ("Permission denied (os error 13)", "permission_denied"),
            ("cannot read /home/someone/a", "unreadable"),
            ("Address already in use (os error 98)", "port_in_use"),
            ("Connection refused (os error 111)", "device_unavailable"),
            ("operation timed out", "timed_out"),
            ("HTTP 403 Forbidden", "declined"),
            ("HTTP 401 Unauthorized", "pin_required"),
            ("network is down", "network_unavailable"),
            ("something unexpected", "transfer_failed"),
        ] {
            assert_eq!(
                classify_error(&anyhow!(cause.to_string())).0,
                code,
                "{cause}"
            );
        }
    }

    #[test]
    fn receive_failures_carry_a_code_the_shell_translates() {
        for (message, code) in [
            ("No space left on device (os error 28)", "disk_full"),
            ("Disk quota exceeded (os error 122)", "disk_full"),
            ("Permission denied (os error 13)", "permission_denied"),
            ("Read-only file system (os error 30)", "permission_denied"),
            ("Unsafe symlink in remote path", "unsafe_path"),
            (
                "Received size did not match the request",
                "integrity_failed",
            ),
            (
                "Received file failed integrity validation",
                "integrity_failed",
            ),
            ("Could not validate received file", "integrity_failed"),
            ("Transfer timed out", "timed_out"),
            ("Broken pipe (os error 32)", "transfer_failed"),
        ] {
            assert_eq!(receive_failure_code(message), code, "{message}");
        }
    }

    #[tokio::test]
    async fn outgoing_text_retries_against_a_pin_protected_receiver() {
        let directory = std::env::temp_dir().join(format!(
            "omarchy-nearby-pin-test-{}-{}",
            std::process::id(),
            FileId::new().as_str()
        ));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let (mut server, _events) = LocalSendServer::builder()
            .alias("Pinned")
            .port(0)
            .save_dir(&directory)
            .protocol(Protocol::Http)
            .pin("123456")
            .auto_accept(true)
            .build()
            .await
            .unwrap();
        let mut target = DeviceInfo::new("Pinned".into(), server.port(), Protocol::Http);
        target.ip = Some("127.0.0.1".into());
        target.fingerprint = "pin-test-target".into();
        let identity = DeviceInfo::new("Nearby test".into(), 53317, Protocol::Http);
        let certificate = generate_tls_certificate().unwrap();

        let (cancel_tx, cancel_rx) = oneshot::channel();
        let missing = send_payload(
            "pin-missing".into(),
            identity.clone(),
            certificate.clone(),
            target.clone(),
            vec![],
            Some("hello".into()),
            None,
            cancel_rx,
        )
        .await
        .unwrap();
        assert_eq!(missing, SendPayloadOutcome::PinRequired);
        drop(cancel_tx);

        let (cancel_tx, cancel_rx) = oneshot::channel();
        let invalid = send_payload(
            "pin-invalid".into(),
            identity.clone(),
            certificate.clone(),
            target.clone(),
            vec![],
            Some("hello".into()),
            Some("000000".into()),
            cancel_rx,
        )
        .await
        .unwrap();
        assert_eq!(invalid, SendPayloadOutcome::InvalidPin);
        drop(cancel_tx);

        let (cancel_tx, cancel_rx) = oneshot::channel();
        let accepted = send_payload(
            "pin-valid".into(),
            identity,
            certificate,
            target,
            vec![],
            Some("hello".into()),
            Some("123456".into()),
            cancel_rx,
        )
        .await
        .unwrap();
        assert_eq!(accepted, SendPayloadOutcome::Finished);
        drop(cancel_tx);

        server.stop();
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    /// Accepts every client certificate and records that one arrived at all.
    /// Rejecting is `rustls`' job: a client that presents nothing never reaches
    /// this verifier, so the flag alone distinguishes the two.
    #[derive(Debug)]
    struct RecordingClientVerifier {
        presented: Arc<std::sync::atomic::AtomicBool>,
        algorithms: rustls::crypto::WebPkiSupportedAlgorithms,
    }

    impl rustls::server::danger::ClientCertVerifier for RecordingClientVerifier {
        fn root_hint_subjects(&self) -> &[rustls::DistinguishedName] {
            &[]
        }

        fn verify_client_cert(
            &self,
            _end_entity: &rustls::pki_types::CertificateDer<'_>,
            _intermediates: &[rustls::pki_types::CertificateDer<'_>],
            _now: rustls::pki_types::UnixTime,
        ) -> std::result::Result<rustls::server::danger::ClientCertVerified, rustls::Error>
        {
            self.presented
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(rustls::server::danger::ClientCertVerified::assertion())
        }

        fn verify_tls12_signature(
            &self,
            message: &[u8],
            cert: &rustls::pki_types::CertificateDer<'_>,
            dss: &rustls::DigitallySignedStruct,
        ) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error>
        {
            rustls::crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
        }

        fn verify_tls13_signature(
            &self,
            message: &[u8],
            cert: &rustls::pki_types::CertificateDer<'_>,
            dss: &rustls::DigitallySignedStruct,
        ) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error>
        {
            rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
        }

        fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
            self.algorithms.supported_schemes()
        }
    }

    #[tokio::test]
    async fn outgoing_https_transfer_presents_a_client_certificate() {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let presented = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let receiver_certificate = generate_tls_certificate().unwrap();
        let key = rustls_pemfile::private_key(&mut std::io::Cursor::new(
            receiver_certificate.key_pem.as_bytes(),
        ))
        .unwrap()
        .unwrap();
        let config = rustls::ServerConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_client_cert_verifier(Arc::new(RecordingClientVerifier {
                presented: presented.clone(),
                algorithms: provider.signature_verification_algorithms,
            }))
            .with_single_cert(
                vec![rustls::pki_types::CertificateDer::from(
                    receiver_certificate.cert_der.clone(),
                )],
                key,
            )
            .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let acceptor = acceptor.clone();
                // Finish the handshake, then hang up. The peer only has to be
                // real enough to demand a certificate; answering the request
                // would test the receiver, which is not what is at stake here.
                tokio::spawn(async move {
                    let _ = acceptor.accept(stream).await;
                });
            }
        });

        let mut target = DeviceInfo::new("Mutual TLS".into(), port, Protocol::Https);
        target.ip = Some("127.0.0.1".into());
        target.fingerprint = receiver_certificate.fingerprint.clone();
        let identity = DeviceInfo::new("Nearby test".into(), 53317, Protocol::Https);
        let certificate = generate_tls_certificate().unwrap();

        let (cancel_tx, cancel_rx) = oneshot::channel();
        let _ = tokio::time::timeout(
            Duration::from_secs(20),
            send_payload(
                "mutual-tls".into(),
                identity,
                certificate,
                target,
                vec![],
                Some("hello".into()),
                None,
                cancel_rx,
            ),
        )
        .await;
        drop(cancel_tx);

        assert!(
            presented.load(std::sync::atomic::Ordering::SeqCst),
            "an outgoing HTTPS transfer must present a client certificate, \
             or a LocalSend peer aborts the handshake with `certificate required`"
        );
    }

    #[test]
    fn discovery_start_defaults_to_cached_mode_and_accepts_forced_scan() {
        assert!(matches!(
            serde_json::from_str::<Command>(r#"{"command":"discovery_start"}"#).unwrap(),
            Command::DiscoveryStart { force_full: false }
        ));
        assert!(matches!(
            serde_json::from_str::<Command>(r#"{"command":"discovery_start","force_full":true}"#)
                .unwrap(),
            Command::DiscoveryStart { force_full: true }
        ));
    }

    #[test]
    fn duplicate_interfaces_produce_one_subnet_scan() {
        let (subnets, targets) = http_scan_targets(vec![
            (
                Ipv4Addr::new(192, 168, 1, 10),
                Ipv4Addr::new(255, 255, 255, 0),
            ),
            (
                Ipv4Addr::new(192, 168, 1, 11),
                Ipv4Addr::new(255, 255, 255, 0),
            ),
            (
                Ipv4Addr::new(192, 168, 1, 10),
                Ipv4Addr::new(255, 255, 255, 0),
            ),
        ]);
        assert_eq!(subnets, vec!["192.168.1.0/24"]);
        assert_eq!(targets.len(), 252);
        assert!(!targets.contains(&"192.168.50.10".to_string()));
        assert!(!targets.contains(&"192.168.50.11".to_string()));
    }

    #[test]
    fn multiple_subnets_are_combined_into_one_target_pool() {
        let (subnets, targets) = http_scan_targets(vec![
            (Ipv4Addr::new(10, 0, 0, 2), Ipv4Addr::new(255, 255, 255, 0)),
            (
                Ipv4Addr::new(192, 168, 1, 2),
                Ipv4Addr::new(255, 255, 255, 0),
            ),
        ]);
        assert_eq!(subnets, vec!["10.0.0.0/24", "192.168.1.0/24"]);
        assert_eq!(targets.len(), 506);
        assert!(targets.contains(&"10.0.0.1".to_string()));
        assert!(targets.contains(&"192.168.1.1".to_string()));
    }

    #[test]
    fn real_netmask_controls_scan_range() {
        let (subnets, targets) = http_scan_targets(vec![(
            Ipv4Addr::new(192, 168, 1, 10),
            Ipv4Addr::new(255, 255, 254, 0),
        )]);
        assert_eq!(subnets, vec!["192.168.0.0/23"]);
        assert_eq!(targets.len(), 509);
        assert!(targets.contains(&"192.168.0.1".to_string()));
        assert!(targets.contains(&"192.168.1.254".to_string()));
        assert!(!targets.contains(&"192.168.0.0".to_string()));
        assert!(!targets.contains(&"192.168.1.255".to_string()));
        assert!(!targets.contains(&"192.168.1.10".to_string()));
    }

    #[test]
    fn large_subnet_is_capped_to_local_24() {
        let (subnets, targets) = http_scan_targets(vec![(
            Ipv4Addr::new(10, 20, 30, 40),
            Ipv4Addr::new(255, 255, 0, 0),
        )]);
        assert_eq!(subnets, vec!["10.20.0.0/16"]);
        assert_eq!(targets.len(), 253);
        assert!(targets.contains(&"10.20.30.1".to_string()));
        assert!(!targets.contains(&"10.20.31.1".to_string()));
    }

    #[test]
    fn cache_candidates_are_recent_valid_lan_ips_and_deduplicated() {
        let mut phone = DeviceInfo::new("Phone".into(), 42424, Protocol::Http);
        phone.fingerprint = "phone".into();
        phone.ip = Some("192.168.50.139".into());
        let mut duplicate_ip = DeviceInfo::new("Tablet".into(), 42424, Protocol::Http);
        duplicate_ip.fingerprint = "tablet".into();
        duplicate_ip.ip = Some("192.168.50.139".into());
        let mut invalid = DeviceInfo::new("Invalid".into(), 53317, Protocol::Https);
        invalid.fingerprint = "invalid".into();
        invalid.ip = Some("127.0.0.1".into());
        let mut expired = DeviceInfo::new("Expired".into(), 53317, Protocol::Https);
        expired.fingerprint = "expired".into();
        expired.ip = Some("192.168.50.173".into());
        let registry = Arc::new(Mutex::new(HashMap::from([
            (
                phone.fingerprint.clone(),
                Peer {
                    device: phone,
                    last_seen: Instant::now(),
                },
            ),
            (
                duplicate_ip.fingerprint.clone(),
                Peer {
                    device: duplicate_ip,
                    last_seen: Instant::now(),
                },
            ),
            (
                invalid.fingerprint.clone(),
                Peer {
                    device: invalid,
                    last_seen: Instant::now(),
                },
            ),
            (
                expired.fingerprint.clone(),
                Peer {
                    device: expired,
                    last_seen: Instant::now() - PEER_TTL - Duration::from_secs(1),
                },
            ),
        ])));
        let interfaces = vec![(
            Ipv4Addr::new(192, 168, 50, 10),
            Ipv4Addr::new(255, 255, 255, 0),
        )];
        let candidates = cached_candidate_devices(&registry, &interfaces);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].ip.as_deref(), Some("192.168.50.139"));
        assert_eq!(candidates[0].port, 42424);
        assert_eq!(candidates[0].protocol, Protocol::Http);
    }

    #[test]
    fn cache_candidate_uses_real_subnet_beyond_capped_scan_range() {
        let mut peer = DeviceInfo::new("Peer".into(), 42424, Protocol::Http);
        peer.fingerprint = "peer".into();
        peer.ip = Some("10.20.31.50".into());
        let registry = Arc::new(Mutex::new(HashMap::from([(
            peer.fingerprint.clone(),
            Peer {
                device: peer,
                last_seen: Instant::now(),
            },
        )])));
        let interfaces = vec![(Ipv4Addr::new(10, 20, 30, 40), Ipv4Addr::new(255, 255, 0, 0))];
        let candidates = cached_candidate_devices(&registry, &interfaces);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].ip.as_deref(), Some("10.20.31.50"));
    }

    #[test]
    fn cache_hit_skips_full_scan_and_cache_miss_removes_attempted_ip() {
        let targets = vec!["192.168.50.1".into(), "192.168.50.139".into()];
        let attempted = HashSet::from(["192.168.50.139".to_string()]);
        assert!(remaining_subnet_targets(targets.clone(), &attempted, true).is_none());
        assert_eq!(
            remaining_subnet_targets(targets, &attempted, false).unwrap(),
            vec!["192.168.50.1"]
        );
    }

    #[test]
    fn changed_ip_replaces_cached_address_for_same_peer_identity() {
        let mut cached = DeviceInfo::new("Test Phone".into(), 53317, Protocol::Https);
        cached.fingerprint = "patient-avocado".into();
        cached.ip = Some("192.168.50.139".into());
        let fingerprint = cached.fingerprint.clone();
        let registry = Arc::new(Mutex::new(HashMap::from([(
            fingerprint.clone(),
            Peer {
                device: cached.clone(),
                last_seen: Instant::now(),
            },
        )])));
        let mut moved = cached;
        moved.ip = Some("192.168.50.173".into());
        record_peer(&registry, &test_gate(), moved);
        assert_eq!(
            registry.lock().unwrap()[&fingerprint].device.ip.as_deref(),
            Some("192.168.50.173")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn multicast_peer_during_grace_skips_fallback_decision() {
        let registry = Arc::new(Mutex::new(HashMap::new()));
        let round_started = Instant::now();
        let future =
            multicast_grace_confirmed_round_peer(&registry, MULTICAST_GRACE, round_started);
        tokio::pin!(future);
        tokio::task::yield_now().await;
        let device = DeviceInfo::new("Phone".into(), 53317, Protocol::Http);
        registry.lock().unwrap().insert(
            device.fingerprint.clone(),
            Peer {
                device,
                last_seen: Instant::now(),
            },
        );
        tokio::time::advance(MULTICAST_GRACE).await;
        assert!(future.await, "a fresh multicast peer must suppress HTTP");
    }

    #[tokio::test(start_paused = true)]
    async fn empty_registry_after_grace_requests_http_fallback() {
        let registry = Arc::new(Mutex::new(HashMap::new()));
        let future =
            multicast_grace_confirmed_round_peer(&registry, MULTICAST_GRACE, Instant::now());
        tokio::pin!(future);
        tokio::task::yield_now().await;
        tokio::time::advance(MULTICAST_GRACE).await;
        assert!(
            !future.await,
            "an empty registry must request HTTP fallback"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn cached_peer_does_not_suppress_fallback_for_a_new_round() {
        let device = DeviceInfo::new("Cached Mac".into(), 53317, Protocol::Http);
        let registry = Arc::new(Mutex::new(HashMap::from([(
            device.fingerprint.clone(),
            Peer {
                device,
                last_seen: Instant::now(),
            },
        )])));
        tokio::time::advance(Duration::from_millis(1)).await;
        let round_started = Instant::now();
        let future =
            multicast_grace_confirmed_round_peer(&registry, MULTICAST_GRACE, round_started);
        tokio::pin!(future);
        tokio::task::yield_now().await;
        tokio::time::advance(MULTICAST_GRACE).await;
        assert!(
            !future.await,
            "a cached peer not refreshed in this round must not suppress HTTP"
        );
        assert_eq!(registry.lock().unwrap().len(), 1, "cache remains visible");
    }

    #[tokio::test(start_paused = true)]
    async fn cancelling_repeated_grace_tasks_leaves_none_running() {
        for _ in 0..20 {
            let registry = Arc::new(Mutex::new(HashMap::new()));
            let task = tokio::spawn(async move {
                multicast_grace_confirmed_round_peer(&registry, MULTICAST_GRACE, Instant::now())
                    .await
            });
            tokio::task::yield_now().await;
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
        }
    }
}
