use super::events::ServerEvent;
use super::state::{ServerState, write_body_to_open_file};
use crate::protocol::{DeviceInfo, FileId, PrepareUploadRequest, PrepareUploadResponse, SessionId};
use axum::{
    Json,
    body::Body,
    extract::{ConnectInfo, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

// Only the handler that created this inode may remove it on failure or
// shutdown. Keep a descriptor alive through publication to prevent inode reuse.
struct PartialUpload {
    path: std::path::PathBuf,
    file: std::fs::File,
}

impl PartialUpload {
    fn create(path: &std::path::Path) -> std::io::Result<(Self, tokio::fs::File)> {
        let file = std::fs::File::create_new(path)?;
        let guard = Self {
            path: path.into(),
            file,
        };
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            // Mark only locked files. An active writer cannot be reclaimed
            // by another helper starting up against the same directory.
            if guard.file.try_lock().is_ok() {
                // SAFETY: the live fd and both byte buffers outlive this call.
                // Unsupported xattrs merely disable cleanup after a crash.
                unsafe {
                    libc::fsetxattr(
                        guard.file.as_raw_fd(),
                        c"user.nearby.partial".as_ptr(),
                        b"1".as_ptr().cast(),
                        1,
                        0,
                    );
                }
            }
        }
        let writer = tokio::fs::File::from_std(guard.file.try_clone()?);
        Ok((guard, writer))
    }

    fn unmark(&self) {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            // SAFETY: the descriptor and NUL-terminated constant are live.
            unsafe {
                libc::fremovexattr(self.file.as_raw_fd(), c"user.nearby.partial".as_ptr());
            }
        }
    }

    fn matches(&self, meta: &std::fs::Metadata) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            self.file
                .metadata()
                .is_ok_and(|own| own.dev() == meta.dev() && own.ino() == meta.ino())
        }
        #[cfg(not(unix))]
        {
            meta.is_file()
        }
    }

    fn is_current(&self) -> bool {
        std::fs::symlink_metadata(&self.path).is_ok_and(|m| self.matches(&m))
    }
}

impl Drop for PartialUpload {
    fn drop(&mut self) {
        if self.is_current() {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Most files a single prepare-upload request may offer.
const MAX_OFFERED_FILES: usize = 10_000;

pub(crate) async fn handle_info(State(state): State<Arc<RwLock<ServerState>>>) -> Response {
    let state = state.read().await;
    Json(state.device.clone()).into_response()
}

pub(crate) async fn handle_register(
    State(state): State<Arc<RwLock<ServerState>>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    Json(mut remote_device): Json<DeviceInfo>,
) -> Response {
    tracing::debug!("Register request from {:?}", remote_device.alias);
    let state = state.read().await;
    remote_device.ip = Some(peer.ip().to_string());
    let _ = state
        .events_tx
        .send(ServerEvent::PeerRegistered(remote_device));
    Json(state.device.clone()).into_response()
}

#[derive(Deserialize)]
pub(crate) struct PrepareUploadParams {
    #[serde(rename = "pin")]
    pin: Option<String>,
}

pub(crate) async fn handle_prepare_upload(
    State(state_ref): State<Arc<RwLock<ServerState>>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    Query(params): Query<PrepareUploadParams>,
    Json(request): Json<PrepareUploadRequest>,
) -> Response {
    // PIN gate runs first, before any session/event work -- a locked-out or
    // unauthenticated peer must never reach the accept flow (which would
    // otherwise answer with 403/409 instead of the correct 401/429).
    {
        let mut state = state_ref.write().await;
        match state.pin_gate.check(params.pin.as_deref(), peer.ip()) {
            crate::server::pin::PinVerdict::Ok => {}
            crate::server::pin::PinVerdict::Unauthorized => {
                return StatusCode::UNAUTHORIZED.into_response();
            }
            crate::server::pin::PinVerdict::LockedOut => {
                return StatusCode::TOO_MANY_REQUESTS.into_response();
            }
        }
    }

    // R7: an empty files map means there is nothing to transfer -- answer
    // 204 immediately, before any session is reserved or accept-event is
    // emitted (a no-op request must not spuriously open a session).
    if request.files.is_empty() {
        return StatusCode::NO_CONTENT.into_response();
    }

    // Bound the offer before reserving a session or asking the user, so an
    // unauthenticated peer cannot push an arbitrarily large list to approval.
    if request.files.len() > MAX_OFFERED_FILES {
        tracing::warn!(
            "Prepare-upload rejected: {} files offered, limit is {}",
            request.files.len(),
            MAX_OFFERED_FILES
        );
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }

    // Reject every offered wire path before reserving state or emitting a
    // prompt, including names of files the user might later decline.
    if request
        .files
        .values()
        .any(|file| crate::path_safety::validate_remote_file_name(&file.file_name).is_err())
    {
        return StatusCode::BAD_REQUEST.into_response();
    }

    // LocalSend represents a text message as exactly one small offered item
    // whose non-empty `preview` is the complete body. Mixed/multi-file offers
    // remain ordinary file transfers even if one item happens to have preview
    // metadata.
    let message_text = if request.files.len() == 1 {
        request.files.values().next().and_then(|file| {
            file.preview
                .as_ref()
                .filter(|text| {
                    !text.is_empty() && file.size <= 1024 * 1024 && text.len() <= 1024 * 1024
                })
                .cloned()
        })
    } else {
        None
    };

    // Short lock: reject a conflicting session, reserve this one with a
    // lightweight placeholder, and read the config for the accept decision.
    // Only the accepted files need tokens and byte accounting.
    // Never hold this guard across the `timeout(...).await` below -- that
    // would deadlock every other concurrent request (including the upload
    // that follows acceptance).
    let (events_tx, auto_accept, accept_timeout, reserved_id) = {
        let mut state = state_ref.write().await;

        state.expire_idle_session();
        if state.current_session.is_some() {
            tracing::warn!("Session already exists, rejecting new session");
            return StatusCode::CONFLICT.into_response();
        }

        let placeholder = crate::core::Session::new(request.info.alias.clone(), HashMap::new());
        let reserved_id = placeholder.id.clone();
        state.current_session = Some(placeholder);

        (
            state.events_tx.clone(),
            state.auto_accept.load(std::sync::atomic::Ordering::Relaxed),
            state.accept_timeout,
            reserved_id,
        )
    };
    let mut reservation = PendingReservation {
        state: state_ref.clone(),
        session_id: Some(reserved_id),
        request_id: None,
    };

    // Decide: auto-accept, or ask the event consumer.
    let decision = if auto_accept {
        crate::server::events::TransferDecision::Accept
    } else {
        let (pending_request, decision_rx) =
            crate::server::events::PendingRequest::new(request.info.clone(), request.files.clone());
        let request_id = pending_request.request_id().to_string();
        reservation.request_id = Some(request_id.clone());
        if events_tx
            .send(crate::server::events::ServerEvent::TransferRequest(
                pending_request,
            ))
            .is_err()
        {
            // No consumer listening -> decline.
            crate::server::events::TransferDecision::Decline
        } else {
            let decision = match tokio::time::timeout(accept_timeout, decision_rx).await {
                Ok(Ok(d)) => d,
                _ => {
                    let _ = events_tx.send(ServerEvent::TransferRequestExpired { request_id });
                    crate::server::events::TransferDecision::Decline
                }
            };
            // The prompt is resolved; only the reservation may still need release.
            reservation.request_id = None;
            decision
        }
    };

    use super::events::TransferDecision;
    let mut tracked_request = None;
    let accepted_files = match decision {
        TransferDecision::Accept => request.files,
        TransferDecision::AcceptTracked(id) => {
            tracked_request = Some(id);
            request.files
        }
        TransferDecision::AcceptFiles(ids) => {
            let ids: std::collections::HashSet<_> = ids.into_iter().collect();
            request
                .files
                .into_iter()
                .filter(|(id, _)| ids.contains(id))
                .collect()
        }
        TransferDecision::Decline => HashMap::new(),
    };

    if accepted_files.is_empty() {
        let mut state = state_ref.write().await;
        state.current_session = None;
        reservation.resolve();
        tracing::info!("Transfer declined (or timed out)");
        return StatusCode::FORBIDDEN.into_response();
    }

    // Build the real session from the accepted files only -- this replaces
    // the placeholder reservation above and generates fresh, random,
    // per-file tokens (R6: no longer derivable from session/file ids).
    let mut session = crate::core::Session::new(request.info.alias.clone(), accepted_files);
    session.tracked = tracked_request.is_some();
    let session_id = session.id.clone();
    let files_map = session.tokens.clone();

    {
        let mut state = state_ref.write().await;
        if let Some(request_id) = tracked_request {
            let _ = state.events_tx.send(ServerEvent::TransferAccepted {
                request_id,
                session_id: message_text.is_none().then(|| session_id.clone()),
            });
        }
        state.current_session = Some(session);
        reservation.resolve();
    }

    // If it's a message, return 204 No Content
    if let Some(text) = message_text {
        let mut state = state_ref.write().await;
        let _ = state
            .events_tx
            .send(crate::server::events::ServerEvent::TextReceived {
                session_id: session_id.clone(),
                text,
                sender_alias: request.info.alias.clone(),
            });

        let _ = state
            .events_tx
            .send(crate::server::events::ServerEvent::SessionCompleted {
                session_id: session_id.clone(),
            });

        state.current_session = None;
        return StatusCode::NO_CONTENT.into_response();
    }

    Json(PrepareUploadResponse {
        session_id,
        files: files_map,
    })
    .into_response()
}

/// Releases prepare-upload's placeholder reservation if the handler is dropped
/// before resolving it. Hyper drops the handler when the sender closes the
/// connection, which is how LocalSend clients cancel while awaiting a decision;
/// without this the receiver answered `409` until the idle sweep.
struct PendingReservation {
    state: Arc<RwLock<ServerState>>,
    session_id: Option<SessionId>,
    /// Set while the local user is being asked, so the prompt can be expired.
    request_id: Option<String>,
}

impl PendingReservation {
    fn resolve(&mut self) {
        self.session_id = None;
    }
}

impl Drop for PendingReservation {
    fn drop(&mut self) {
        let Some(session_id) = self.session_id.take() else {
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let state = self.state.clone();
        let request_id = self.request_id.take();
        runtime.spawn(async move {
            let mut state = state.write().await;
            if state
                .current_session
                .as_ref()
                .is_some_and(|session| session.id == session_id)
            {
                state.current_session = None;
            }
            if let Some(request_id) = request_id {
                tracing::info!("Sender abandoned pending request {}", request_id);
                let _ = state
                    .events_tx
                    .send(ServerEvent::TransferRequestExpired { request_id });
            }
        });
    }
}

#[derive(Deserialize)]
pub(crate) struct UploadParams {
    #[serde(rename = "sessionId")]
    session_id: SessionId,
    #[serde(rename = "fileId")]
    file_id: FileId,
    #[serde(rename = "token")]
    token: crate::protocol::Token,
}

#[derive(Clone)]
struct ReceiveProgressContext {
    session_id: SessionId,
    file_id: FileId,
    file_name: String,
    sender_alias: String,
    total_bytes: u64,
    file_count: usize,
    events_tx: tokio::sync::mpsc::UnboundedSender<crate::server::events::ServerEvent>,
    received_bytes: Arc<AtomicU64>,
    last_emitted: Arc<std::sync::Mutex<Instant>>,
    session_alive: std::sync::Weak<()>,
}

impl ReceiveProgressContext {
    fn add(&self, amount: u64) {
        let previous = self
            .received_bytes
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
                Some(current.saturating_add(amount).min(self.total_bytes))
            })
            .unwrap_or_else(|current| current);
        self.emit(previous.saturating_add(amount).min(self.total_bytes));
    }

    /// Whether the session can still be reported on. A writer learns that its
    /// session ended only at its next chunk, long after the terminal event: a
    /// consumer must not take such late progress for a newer transfer.
    fn session_ended(&self) -> bool {
        self.session_alive.strong_count() == 0
    }

    fn rollback(&self, amount: u64) {
        let previous = self
            .received_bytes
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
                Some(current.saturating_sub(amount))
            })
            .unwrap_or_else(|current| current);
        if self.session_ended() {
            return;
        }
        let _ = self
            .events_tx
            .send(crate::server::events::ServerEvent::FileReceiveProgress {
                session_id: self.session_id.clone(),
                file_id: self.file_id.clone(),
                file_name: self.file_name.clone(),
                sender_alias: self.sender_alias.clone(),
                bytes_received: previous.saturating_sub(amount),
                total_bytes: self.total_bytes,
                file_count: self.file_count,
            });
    }

    fn emit(&self, bytes_received: u64) {
        if self.session_ended() {
            return;
        }
        let mut last = self.last_emitted.lock().expect("progress clock poisoned");
        if bytes_received < self.total_bytes && last.elapsed() < Duration::from_millis(75) {
            return;
        }
        *last = Instant::now();
        let _ = self
            .events_tx
            .send(crate::server::events::ServerEvent::FileReceiveProgress {
                session_id: self.session_id.clone(),
                file_id: self.file_id.clone(),
                file_name: self.file_name.clone(),
                sender_alias: self.sender_alias.clone(),
                bytes_received,
                total_bytes: self.total_bytes,
                file_count: self.file_count,
            });
    }
}

async fn fail_receive_session(
    state_ref: &Arc<RwLock<ServerState>>,
    session_id: &SessionId,
    message: &str,
) {
    let mut state = state_ref.write().await;
    if state
        .current_session
        .as_ref()
        .is_some_and(|s| s.id == *session_id)
    {
        state.current_session = None;
        let _ = state.events_tx.send(ServerEvent::SessionFailed {
            session_id: session_id.clone(),
            message: message.into(),
        });
    }
}

async fn end_upload(
    state_ref: &Arc<RwLock<ServerState>>,
    session_id: &SessionId,
    file_id: &FileId,
) {
    let mut state = state_ref.write().await;
    if let Some(session) = state
        .current_session
        .as_mut()
        .filter(|session| session.id == *session_id)
    {
        session.end_upload(file_id);
    }
}

#[axum::debug_handler]
pub(crate) async fn handle_upload(
    State(state_ref): State<Arc<RwLock<ServerState>>>,
    Query(params): Query<UploadParams>,
    body: Body,
) -> Response {
    let mut state = state_ref.write().await;

    // Verify session
    let (
        file_name,
        session_id,
        sender_alias,
        declared_size,
        declared_sha,
        events_tx,
        received_bytes,
        total_bytes,
        file_count,
        receive_rate_limit_bytes_per_second,
        active_uploads,
        session_alive,
    ) = if let Some(session) = &state.current_session {
        if session.id != params.session_id {
            tracing::warn!(
                "Upload rejected: Session ID mismatch. Expected {}, got {}",
                session.id,
                params.session_id
            );
            return StatusCode::FORBIDDEN.into_response();
        }

        // Verify token against the session's random per-file token (R6) --
        // never re-derive it, only compare against what was issued.
        if !session.verify_token(&params.file_id, &params.token) {
            tracing::warn!("Upload rejected: Token mismatch");
            return StatusCode::FORBIDDEN.into_response();
        }

        // Find file metadata
        if let Some(meta) = session.files.get(&params.file_id) {
            (
                meta.file_name.clone(),
                session.id.clone(),
                session.sender_alias.clone(),
                meta.size,
                meta.sha256.clone(),
                state.events_tx.clone(),
                session.received_bytes.clone(),
                session.total_bytes,
                session.files.len(),
                state.receive_rate_limit_bytes_per_second,
                session.active_uploads.clone(),
                Arc::downgrade(&session.alive),
            )
        } else {
            tracing::warn!(
                "Upload rejected: File ID {} not found in session",
                params.file_id
            );
            return StatusCode::NOT_FOUND.into_response();
        }
    } else {
        tracing::warn!("Upload rejected: No active session");
        return StatusCode::FORBIDDEN.into_response();
    };

    let save_dir = state.save_dir.clone();
    let final_probe = match crate::path_safety::safe_join(&save_dir, &file_name) {
        Ok(path) => path,
        Err(e) => {
            tracing::warn!("Upload rejected: {}", e);
            return StatusCode::BAD_REQUEST.into_response();
        }
    };

    // A token authorizes one upload of its file. Reject repeats of a received
    // file and concurrent requests for a file in progress before touching disk.
    if !state
        .current_session
        .as_mut()
        .is_some_and(|session| session.begin_upload(&params.file_id))
    {
        tracing::warn!(
            "Upload rejected: File ID {} is already uploading or received",
            params.file_id
        );
        return StatusCode::CONFLICT.into_response();
    }

    // Serialize creation records with cancellation. Existing directories,
    // including empty ones, never belong to this session.
    let tracked = state.current_session.as_ref().is_some_and(|s| s.tracked);
    if let Some(parent) = final_probe.parent() {
        let mut path = save_dir.clone();
        for part in parent
            .strip_prefix(&save_dir)
            .expect("safe_join uses save_dir")
            .components()
        {
            path.push(part);
            let created = match tokio::fs::create_dir(&path).await {
                Ok(()) => true,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
                Err(_) => {
                    drop(state);
                    end_upload(&state_ref, &session_id, &params.file_id).await;
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            };
            let Some(metadata) = tokio::fs::symlink_metadata(&path)
                .await
                .ok()
                .filter(|m| m.is_dir())
            else {
                drop(state);
                end_upload(&state_ref, &session_id, &params.file_id).await;
                return StatusCode::BAD_REQUEST.into_response();
            };
            if tracked && created {
                let _ = events_tx.send(ServerEvent::ReceivePathCreated {
                    session_id: session_id.clone(),
                    path: path.clone(),
                    metadata,
                });
            }
        }
    }
    drop(state);

    // Remote session and file ids are opaque protocol values, never path
    // components. A random name also keeps each upload's partial file private.
    let temp_path = save_dir.join(format!(".nearby-{}.part", uuid::Uuid::new_v4().simple()));
    let Ok((partial, file)) = PartialUpload::create(&temp_path) else {
        end_upload(&state_ref, &session_id, &params.file_id).await;
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let progress = ReceiveProgressContext {
        session_id: session_id.clone(),
        file_id: params.file_id.clone(),
        file_name: file_name.clone(),
        sender_alias: sender_alias.clone(),
        total_bytes,
        file_count,
        events_tx,
        received_bytes,
        last_emitted: Arc::new(std::sync::Mutex::new(
            Instant::now() - Duration::from_secs(1),
        )),
        session_alive: session_alive.clone(),
    };
    let callback_progress = progress.clone();
    let file_reported = Arc::new(AtomicU64::new(0));
    let callback_file_reported = file_reported.clone();
    let mut previous_file_bytes = 0_u64;
    active_uploads.fetch_add(1, Ordering::Relaxed);
    let body_result = write_body_to_open_file(
        body,
        file,
        declared_size,
        receive_rate_limit_bytes_per_second,
        move || session_alive.strong_count() > 0,
        move |file_bytes| {
            let delta = file_bytes.saturating_sub(previous_file_bytes);
            previous_file_bytes = file_bytes;
            callback_file_reported.store(file_bytes, Ordering::Relaxed);
            callback_progress.add(delta);
        },
    )
    .await;
    active_uploads.fetch_sub(1, Ordering::Relaxed);
    let body_len = match body_result {
        Ok(bytes_written) => bytes_written,
        Err(e) => {
            progress.rollback(file_reported.load(Ordering::Relaxed));

            tracing::error!("Failed to save file to {:?}: {}", temp_path, e);
            let message = if e.kind() == std::io::ErrorKind::InvalidData {
                "Received size did not match the request"
            } else {
                "Connection lost during transfer"
            };
            fail_receive_session(&state_ref, &session_id, message).await;
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    // Validate the received bytes against the metadata declared in
    // prepare-upload. A truncated body (network cut, or a misbehaving client
    // that illegally splits the upload into multiple POSTs) would otherwise
    // be saved as a partial file and the session wrongly marked complete.
    // On any mismatch: discard the partial, return 500 ("Unknown error by
    // receiver", per the LocalSend v2.1 spec's upload error table), and fail
    // the session without recording or completing the rejected file. The
    // sender must prepare a new session before retrying.
    if body_len != declared_size {
        progress.rollback(body_len);
        tracing::warn!(
            "Upload size mismatch for {:?}: declared {} bytes, received {} bytes; discarding partial",
            temp_path,
            declared_size,
            body_len
        );

        fail_receive_session(
            &state_ref,
            &session_id,
            "Received size did not match the request",
        )
        .await;
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    // When the sender advertised a sha256, verify the bytes on disk match it
    // (case-insensitive hex). Size can be right while the contents are
    // corrupt; reject those the same way.
    if let Some(expected_sha) = declared_sha {
        match crate::sha256_from_file(&temp_path).await {
            Ok(actual) if actual.eq_ignore_ascii_case(&expected_sha) => {}
            Ok(actual) => {
                progress.rollback(body_len);
                tracing::warn!(
                    "Upload sha256 mismatch for {:?}: declared {}, computed {}; discarding",
                    temp_path,
                    expected_sha,
                    actual
                );

                fail_receive_session(
                    &state_ref,
                    &session_id,
                    "Received file failed integrity validation",
                )
                .await;
                return StatusCode::UNPROCESSABLE_ENTITY.into_response();
            }
            Err(e) => {
                progress.rollback(body_len);
                tracing::error!("Failed to hash uploaded file {:?}: {}", temp_path, e);

                fail_receive_session(&state_ref, &session_id, "Could not validate received file")
                    .await;
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }

    // Reacquire lock for state updates
    let mut state = state_ref.write().await;

    // The write above was lock-free and may have taken a long time (large /
    // multi-GB files). The session validated before the write started may
    // have since been cancelled or timed out and replaced by a brand-new
    // session. Re-validate identity before touching session state: a stale
    // upload must never be recorded against a different session's
    // accounting, since a foreign file id could otherwise push an unrelated
    // session to "all done".
    let still_current = state
        .current_session
        .as_ref()
        .map(|session| session.id == session_id)
        .unwrap_or(false);

    // Record this file as received on the (still-current) session; a
    // multi-file transfer only closes once every accepted file has arrived,
    // not after the first one (R5).
    if !still_current {
        return StatusCode::CONFLICT.into_response();
    }
    if !partial.is_current() {
        state.current_session = None;
        let _ = state.events_tx.send(ServerEvent::SessionFailed {
            session_id,
            message: "Partial file changed".into(),
        });
        return StatusCode::CONFLICT.into_response();
    }
    partial.unmark();
    let save_path = match crate::core::commit_temp_file(&save_dir, &file_name, &temp_path).await {
        Ok(path) => path,
        Err(e) => {
            let _ = state.events_tx.send(ServerEvent::SessionFailed {
                session_id: session_id.clone(),
                message: e.to_string(),
            });
            state.current_session = None;
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    if tracked
        && let Ok(metadata) = tokio::fs::symlink_metadata(&save_path).await
        && metadata.is_file()
        && partial.matches(&metadata)
    {
        let _ = state.events_tx.send(ServerEvent::ReceivePathCreated {
            session_id: session_id.clone(),
            path: save_path.clone(),
            metadata,
        });
    }
    tracing::info!("Received file: {:?} for session {}", save_path, session_id);
    let all_done = state
        .current_session
        .as_mut()
        .is_some_and(|session| session.mark_received(&params.file_id));

    // The event queue is unbounded, so terminal/control events are reliable and
    // cannot block the upload path. Progress is throttled before enqueueing.
    // -- a slow or absent event consumer must not stall the transfer.
    // Report the final name after collision resolution.
    let final_file_name = save_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or(file_name);
    let _ = state
        .events_tx
        .send(crate::server::events::ServerEvent::FileReceived {
            session_id: session_id.clone(),
            file_id: params.file_id.clone(),
            file_name: final_file_name,
            path: save_path,
            size: body_len,
            sender_alias,
            // A real binary upload has no inline text body.
            message_text: None,
        });

    if all_done {
        let _ = state
            .events_tx
            .send(crate::server::events::ServerEvent::SessionCompleted { session_id });
        state.current_session = None;
    }

    StatusCode::OK.into_response()
}

#[derive(Deserialize)]
pub(crate) struct CancelParams {
    #[serde(rename = "sessionId")]
    session_id: SessionId,
}

pub(crate) async fn handle_cancel(
    State(state_ref): State<Arc<RwLock<ServerState>>>,
    Query(params): Query<CancelParams>,
) -> Response {
    cancel_session(&state_ref, params.session_id.as_str()).await;
    StatusCode::OK.into_response()
}

/// End the current session if it is `session_id`, for whichever side asked.
/// Dropping the session stops any upload writer at its next chunk, which then
/// discards its partial file.
pub(crate) async fn cancel_session(state_ref: &Arc<RwLock<ServerState>>, session_id: &str) -> bool {
    let mut state = state_ref.write().await;
    let Some(session) = state
        .current_session
        .take_if(|session| session.id.as_str() == session_id)
    else {
        return false;
    };
    let _ = state
        .events_tx
        .send(crate::server::events::ServerEvent::SessionCancelled {
            session_id: session.id.clone(),
        });
    tracing::info!("Session {} cancelled", session_id);
    true
}

#[cfg(test)]
mod partial_tests {
    use super::PartialUpload;
    #[tokio::test]
    async fn dropping_upload_removes_only_the_original_partial() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("partial");
        let upload = PartialUpload::create(&path).unwrap();
        assert!(path.exists());
        drop(upload);
        assert!(!path.exists());
        let upload = PartialUpload::create(&path).unwrap();
        std::fs::rename(&path, dir.path().join("moved")).unwrap();
        std::fs::write(&path, "other").unwrap();
        drop(upload);
        assert_eq!(std::fs::read_to_string(path).unwrap(), "other");
    }
}
