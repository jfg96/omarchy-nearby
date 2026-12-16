function parseLine(line) {
  try { return JSON.parse(String(line || "")) } catch (e) { return null }
}

// The Rust peer registry keeps at most this many peers, and the QML device
// array is that registry's frontend mirror. The same bound applies here so
// LAN identity churn cannot grow the frontend list without limit while the
// discovery view is closed. One limit, one place.
var MAX_DEVICES = 256
// Keep aligned with Omarchy's bar section list.
var BAR_LAYOUT_SECTIONS = ["left", "centerBegin", "center", "centerEnd", "right", "tray"]

function deviceRow(device) {
  if (!device || !device.fingerprint || !device.alias) return null
  return {
    alias: String(device.alias), version: String(device.version || "2.1"), deviceModel: String(device.deviceModel || ""),
    deviceType: String(device.deviceType || "desktop"), fingerprint: String(device.fingerprint),
    port: Number(device.port || 53317), protocol: String(device.protocol || "https"),
    download: device.download === true, ip: String(device.ip || "")
  }
}

function upsertDevice(devices, device) {
  var row = deviceRow(device)
  if (!row) return devices || []
  var next = (devices || []).slice()
  var found = next.findIndex(function(d) { return d.fingerprint === row.fingerprint })
  if (found < 0) next.push(row); else next[found] = row
  next.sort(function(a, b) { return a.alias.localeCompare(b.alias) })
  if (next.length > MAX_DEVICES) next.length = MAX_DEVICES
  return next
}

function snapshotDevices(snapshot) {
  var rows = new Map()
  for (var i = 0; i < (snapshot || []).length; i++) {
    var row = deviceRow(snapshot[i])
    if (row) rows.set(row.fingerprint, row)
  }
  return Array.from(rows.values()).sort(function(a,b) { return a.alias.localeCompare(b.alias) }).slice(0, MAX_DEVICES)
}

function iconFor(type) {
  if (type === "mobile") return "󰄜"
  if (type === "web") return "󰖟"
  if (type === "server" || type === "headless") return "󰒋"
  return "󰍹"
}

function formatBytes(bytes, strings) {
  var value = Number(bytes || 0)
  var number = function(v, d) { return strings ? strings.number(v, d) : (d === undefined ? String(v) : v.toFixed(d)) }
  if (value < 1024) return number(value) + " B"
  var units = ["KB", "MB", "GB", "TB"], i = -1
  do { value /= 1024; i++ } while (value >= 1024 && i < units.length - 1)
  return number(value, value >= 10 ? 0 : 1) + " " + units[i]
}

// Speed and time left come from the progress events of the last few seconds,
// which are frequent enough to smooth over. Bytes that go backwards, as when the
// receiver rolls back a failed upload, start the window again.
var PROGRESS_WINDOW_MS = 5000
var PROGRESS_MIN_SPAN_MS = 1500

function progressSamples(samples, now, bytes) {
  var value = Number(bytes || 0)
  var previous = samples && samples.length ? samples[samples.length - 1] : null
  if (previous && value < previous.bytes) return [{time: now, bytes: value}]
  return (samples || []).filter(function(sample) {
    return now - sample.time <= PROGRESS_WINDOW_MS
  }).concat([{time: now, bytes: value}])
}

function progressRate(samples) {
  if (!samples || samples.length < 2) return 0
  var first = samples[0], last = samples[samples.length - 1]
  var span = last.time - first.time
  if (span < PROGRESS_MIN_SPAN_MS) return 0
  return Math.max(0, (last.bytes - first.bytes) * 1000 / span)
}

// Rounded so the line does not change on every event: seconds in steps of
// five, whole minutes, then hours and minutes.
function formatDuration(seconds, strings) {
  var value = Math.max(0, Number(seconds) || 0)
  if (value < 10) return strings.t("transfer.fewSeconds")
  var rounded = Math.ceil(value / 5) * 5
  if (rounded < 60) return strings.t("transfer.seconds", [strings.number(rounded)])
  if (value < 3600) return strings.t("transfer.minutes", [strings.number(Math.ceil(value / 60))])
  var hours = Math.floor(value / 3600), minutes = Math.round((value % 3600) / 60)
  if (minutes === 60) { hours++; minutes = 0 }
  return strings.t("transfer.hoursMinutes", [strings.number(hours), strings.number(minutes)])
}

function progressDetail(samples, total, strings) {
  var rate = progressRate(samples)
  if (rate <= 0) return ""
  var left = Math.max(0, Number(total || 0) - samples[samples.length - 1].bytes)
  return strings.t("transfer.speed", [formatBytes(rate, strings), formatDuration(left / rate, strings)])
}

// The helper names each failure with a stable code. A code this table does not
// know, or a helper that sends none, keeps the helper's English message.
var FAILURE_KEYS = {
  rate_limited: "failure.rateLimited",
  offer_too_large: "failure.offerTooLarge",
  too_many_files: "failure.tooManyFiles",
  too_deep: "failure.tooDeep",
  unsafe_path: "failure.unsafePath",
  invalid_utf8: "failure.invalidEncoding",
  no_files: "failure.noFiles",
  unsupported_entry: "failure.unsupportedEntry",
  permission_denied: "failure.permissionDenied",
  unreadable: "failure.unreadable",
  port_in_use: "failure.portInUse",
  device_unavailable: "failure.deviceUnavailable",
  timed_out: "failure.timedOut",
  declined: "failure.declined",
  pin_required: "failure.pinRequired",
  network_unavailable: "failure.networkUnavailable",
  transfer_failed: "status.transferFailed",
  busy: "failure.busy",
  invalid_pin: "failure.invalidPin",
  text_too_large: "failure.textTooLarge",
  pin_update_failed: "pin.updateFailed",
  command_too_long: "failure.internal",
  invalid_command: "failure.internal",
  disk_full: "failure.diskFull",
  integrity_failed: "failure.integrityFailed"
}

function failureText(code, message, strings, fallbackKey) {
  var key = Object.prototype.hasOwnProperty.call(FAILURE_KEYS, String(code)) ? FAILURE_KEYS[String(code)] : ""
  if (key !== "") return strings.t(key)
  if (message) return String(message)
  return strings.t(fallbackKey || "status.transferFailed")
}

// A text message is one offered item up to 1 MiB whose preview is the whole
// message: the rule the receiver itself applies. Its item name is a random one
// the sender chose, so summaries call it a message instead.
function incomingMessage(files) {
  if (!files || files.length !== 1) return ""
  var file = files[0] || {}
  var preview = typeof file.preview === "string" ? file.preview : ""
  return preview !== "" && Number(file.size || 0) <= 1024 * 1024 ? preview : ""
}

function incomingSummary(files, strings) {
  var untitled = strings ? strings.t("transfer.untitled") : "Transfer"
  if (!files || files.length === 0) return untitled
  if (incomingMessage(files) !== "") return strings ? strings.t("transfer.message") : "Message"
  var first = String(files[0].name || untitled)
  if (files.length === 1) return first
  var more = files.length - 1
  if (!strings) return first + " + " + more + " more"
  return strings.tn("transfer.andMore", more, [first, strings.number(more)])
}

// Desktop notification bodies are rendered as markup, so remote text must be
// escaped before it is placed in one.
function notificationText(value) {
  return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

// A name read from a path on disk, cleaned as the helper cleans remote names:
// on one line and without direction marks that change how it reads.
function plainName(value) {
  return String(value || "").replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "")
}

// Peers can open and withdraw requests as fast as they like, and each
// notification stays in the history, so they are spaced out. The requests
// themselves still reach the panel.
var NOTIFICATION_INTERVAL_MS = 5000

function notificationDue(last, now) {
  return last === null || now - last >= NOTIFICATION_INTERVAL_MS
}

// The preview decodes a received picture inside the shell, so it is limited to
// the common raster types, as identified from the file's bytes by `file`.
// Only these pictures are decoded inside the shell. The rest are converted to
// a PNG by bin/nearby-preview-image in a separate process: phone formats a
// stock shell cannot decode, and TIFF and BMP, whose decoders must not run on a
// peer's file in the process that draws the whole desktop shell.
var DIRECT_PREVIEW_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"]
var CONVERTED_PREVIEW_TYPES = ["image/heic", "image/heif", "image/avif", "image/jxl", "image/tiff", "image/bmp", "image/x-ms-bmp"]

function imagePreviewMode(mimeType) {
  var type = String(mimeType || "")
  if (DIRECT_PREVIEW_TYPES.indexOf(type) >= 0) return "direct"
  if (CONVERTED_PREVIEW_TYPES.indexOf(type) >= 0) return "convert"
  return ""
}

function previewableImage(mimeType) {
  return imagePreviewMode(mimeType) !== ""
}

// A local path as a file URL. Every segment is escaped so a name containing
// `#`, `?` or `%` is not read as URL syntax.
function fileUrl(path) {
  return "file://" + String(path || "").split("/").map(encodeURIComponent).join("/")
}

function enqueueIncoming(queue, request) {
  var next = (queue || []).slice()
  if (!request || !request.requestId) return next
  for (var i = 0; i < next.length; i++) {
    if (next[i] && next[i].requestId === request.requestId) {
      next[i] = request
      return next
    }
  }
  next.push(request)
  return next
}

// Received texts set aside because a newer one took their place, most recent
// first: each returns to the screen as the one before it is copied or
// dismissed. Bounded so the list cannot grow without limit; past the bound
// the oldest text is dropped.
var MAX_HELD_TEXTS = 16
function holdText(held, text, sender) {
  var next = (held || []).slice(0, MAX_HELD_TEXTS - 1)
  next.unshift({text: String(text || ""), sender: String(sender || "")})
  return next
}

function removeIncoming(queue, requestId) {
  return (queue || []).filter(function(request) {
    return request && request.requestId !== requestId
  })
}

function currentIncoming(queue) {
  return queue && queue.length ? queue[0] : null
}

function hasIncoming(queue, requestId) {
  if (!requestId) return false
  return (queue || []).some(function(request) {
    return request && request.requestId === requestId
  })
}

// Clicking a notification asks the service to show what it announced: an
// incoming request (showRequest) or a finished receive (showResult). The
// service does so only while that request is pending or that result is still
// on screen. A notification helper older than --exec refuses the option before
// showing anything, so the plain notification is sent instead. Every value is
// a separate argument; bash never re-parses one as code, and the method comes
// from this fixed list.
var PANEL_NOTIFICATION_METHODS = ["showRequest", "showResult"]

function panelNotificationCommand(method, id, notifyArgs) {
  if (!id || PANEL_NOTIFICATION_METHODS.indexOf(method) < 0) return ["omarchy-notification-send"].concat(notifyArgs)
  var script = 'id=$1; shift; omarchy-notification-send "$@" --exec omarchy-shell -q oma.nearby ' + method + ' "$id" 2>/dev/null || exec omarchy-notification-send "$@"'
  return ["bash", "-c", script, "nearby-notify", String(id)].concat(notifyArgs)
}

function incomingNotificationCommand(requestId, notifyArgs) {
  return panelNotificationCommand("showRequest", requestId, notifyArgs)
}

// A received message that is exactly one web link, as any LocalSend sender
// shares a page, can be opened in the browser. Only http and https, with an ASCII host and no
// user name or password, and only printable ASCII after it: the host shown is
// then the host the browser opens, and "https://bank.example@evil.example" or
// a look-alike Unicode host is never offered. Anything else stays text to copy.
var MAX_LINK_LENGTH = 2048
var LINK_PATTERN = /^https?:\/\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)(?::([0-9]{1,5}))?(?:[\/?#][\x21-\x7e]*)?$/

function receivedLink(text) {
  var value = String(text || "").trim()
  if (value === "" || value.length > MAX_LINK_LENGTH) return null
  var match = LINK_PATTERN.exec(value)
  if (!match || Number(match[2]) > 65535) return null
  var host = match[1].toLowerCase()
  var labels = host.split(".")
  // Browsers expand short, hexadecimal and octal IPv4 spellings.
  if (/^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels[labels.length-1])) {
    if (labels.length !== 4 || !labels.every(function(part) {
      return /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255
    })) return null
  }
  return {url: value, host: host}
}

// What "show in folder" points at once a receive is on screen. One file is
// selected. Several files under one top-level folder select that folder, the
// one the sender chose. Anything else, such as several loose files, opens the
// save folder itself. A path outside the save folder is never offered.
function receivedTopEntry(saveDirectory, path) {
  var base = String(saveDirectory || "").replace(/\/+$/, "")
  var file = String(path || "")
  if (base === "" || file.indexOf(base + "/") !== 0) return ""
  var first = file.slice(base.length + 1).split("/")[0]
  return first === "" ? "" : base + "/" + first
}

function receivedShowTarget(saveDirectory, fileCount, lastPath, top, mixed) {
  var base = String(saveDirectory || "").replace(/\/+$/, "")
  if (base === "" || fileCount < 1) return null
  if (fileCount === 1 && receivedTopEntry(base, lastPath) !== "") return {mode: "item", path: String(lastPath)}
  if (!mixed && top !== "") return {mode: "item", path: top}
  return {mode: "folder", path: base}
}

function outgoingCommand(pending, transferId, pin) {
  if (!pending || !pending.device || (pending.kind !== "files" && pending.kind !== "text")) return null
  var command = {command:pending.kind === "files" ? "send_files" : "send_text", transfer_id:transferId, device:pending.device}
  if (pending.kind === "files") command.paths = (pending.paths || []).slice()
  else command.text = String(pending.text || "")
  if (typeof pin === "string" && pin !== "") command.pin = pin
  return command
}

function viewAfterOutgoing(hasPendingIncoming, terminalState) {
  return hasPendingIncoming ? "incoming" : terminalState
}

// The plugin's own entry in shell.json, or null when it is not there yet.
//
// The service reads its settings from the shell config rather than waiting for
// a bar widget to hand them over. Widgets are built once per monitor and get
// their `settings` injected a tick after they are created, so a widget cannot
// report the persisted state at the moment it starts up, and several widgets
// reporting the same state is redundant rather than authoritative.
//
// Null means "shell.json has not been applied yet", not "no settings": the
// shell only keeps this plugin loaded while the entry exists, so an absent
// entry is a config that has not arrived rather than one that says nothing.
function barEntry(config, pluginId) {
  var id = String(pluginId || "")
  if (!config || typeof config !== "object" || id === "") return null
  var layout = config.bar && typeof config.bar === "object" ? config.bar.layout : null
  var regions = BAR_LAYOUT_SECTIONS
  for (var r = 0; r < regions.length; r++) {
    var entries = layout && Array.isArray(layout[regions[r]]) ? layout[regions[r]] : []
    for (var e = 0; e < entries.length; e++) {
      var entry = entries[e]
      if (typeof entry === "string") {
        if (entry === id) return { id: id, settings: {} }
        continue
      }
      if (!entry || typeof entry !== "object") continue
      if (String(entry.id || "") !== id) continue
      var settings = {}
      for (var key in entry) if (key !== "id") settings[key] = entry[key]
      return { id: String(entry.id), settings: settings }
    }
  }
  var plugins = Array.isArray(config.plugins) ? config.plugins : []
  for (var p = 0; p < plugins.length; p++) {
    var plugin = plugins[p]
    if (!plugin || typeof plugin !== "object" || String(plugin.id || "") !== id) continue
    var pluginSettings = {}
    for (var pluginKey in plugin) if (pluginKey !== "id") pluginSettings[pluginKey] = plugin[pluginKey]
    return { id: String(plugin.id), settings: pluginSettings }
  }
  return null
}

// A compatibility config read from disk on hosts whose scoped plugin API no
// longer injects shell.json. Anything that is not an object is a config that
// has not arrived: null keeps the receiver off until a valid file exists.
function parseShellConfig(text) {
  try {
    const parsed = JSON.parse(String(text || ""))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch (_) {
    return null
  }
}

// Quattro accepts a bare id in bar.layout, but its inline-settings writer can
// only attach settings to object entries. Promote a matching string in place
// before writing the first setting; top-level plugins[] does not accept this
// form in the host and is deliberately excluded.
function hasStringBarEntry(config, pluginId) {
  var id = String(pluginId || "")
  var layout = config && config.bar && typeof config.bar === "object" ? config.bar.layout : null
  if (!layout || id === "") return false
  var regions = BAR_LAYOUT_SECTIONS
  for (var r = 0; r < regions.length; r++) {
    var entries = Array.isArray(layout[regions[r]]) ? layout[regions[r]] : []
    for (var e = 0; e < entries.length; e++) if (entries[e] === id) return true
  }
  return false
}

function promoteStringBarEntry(config, pluginId, settings) {
  var id = String(pluginId || "")
  var layout = config && config.bar && typeof config.bar === "object" ? config.bar.layout : null
  if (!layout || id === "") return false
  var regions = BAR_LAYOUT_SECTIONS
  for (var r = 0; r < regions.length; r++) {
    var entries = Array.isArray(layout[regions[r]]) ? layout[regions[r]] : []
    for (var e = 0; e < entries.length; e++) {
      if (entries[e] !== id) continue
      var promoted = { id: id }
      for (var key in settings) if (key !== "id") promoted[key] = settings[key]
      entries[e] = promoted
      return true
    }
  }
  return false
}

// Receiving is on unless the entry says otherwise, and off until the entry
// exists at all, so a persisted "off" cannot be missed while the config is
// still loading.
function receiverEnabledIn(entry) {
  return !!entry && entry.settings.receiverEnabled !== false
}

// The folder for received files, when the entry names one. The helper ignores
// a relative location, so one is treated here as no choice at all rather than
// shown as a folder that would not be used.
function downloadDirIn(settings) {
  var value = settings ? settings.downloadDir : ""
  return typeof value === "string" && value.charAt(0) === "/" ? value : ""
}

// Whether a folder is the home directory or one that contains it. Received
// files and folders keep the names their sender gave them, and only a name that
// is already taken is changed, so saving straight into such a folder would let
// an accepted transfer add files and folders among the user's own. The paths
// are compared as written, without following links.
function containsHome(path, home) {
  function segments(value) {
    var kept = []
    String(value || "").split("/").forEach(function(segment) {
      if (segment === "..") kept.pop()
      else if (segment !== "" && segment !== ".") kept.push(segment)
    })
    return kept
  }
  var folder = segments(path), target = segments(home)
  return folder.length <= target.length && folder.every(function(segment, index) { return segment === target[index] })
}

// A folder's own name, short enough for a button: the kit's buttons do not
// elide, and the full path is shown in the tooltip.
function folderName(path) {
  var name = String(path || "").replace(/\/+$/, "").split("/").pop() || "/"
  return name.length > 24 ? name.slice(0, 23) + "…" : name
}

// Nearby's release process only ever produces MAJOR.MINOR.PATCH with an
// optional prerelease suffix, so that is all this reads. Anything else is
// null, which callers treat as unknown rather than as equal: a version that
// cannot be read is not one the plugin can vouch for.
function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value || "").trim())
  if (!match) return null
  return {
    release: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : []
  }
}

// SemVer precedence: numeric fields compare as numbers, a prerelease sorts
// before the release it leads up to, and prerelease identifiers compare as
// numbers when both are numeric and as text otherwise.
function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return null
  for (var i = 0; i < 3; i++) {
    if (a.release[i] !== b.release[i]) return a.release[i] < b.release[i] ? -1 : 1
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0
    return a.prerelease.length === 0 ? 1 : -1
  }
  const longest = Math.max(a.prerelease.length, b.prerelease.length)
  for (var j = 0; j < longest; j++) {
    if (j >= a.prerelease.length) return -1
    if (j >= b.prerelease.length) return 1
    const x = a.prerelease[j]
    const y = b.prerelease[j]
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
      continue
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

// A helper is good enough when it is at least the oldest one this plugin knows
// how to drive. This keeps plugin-only releases compatible with the independently
// versioned helper. An unreadable version on either side is still a refusal.
function helperSatisfies(requiredVersion, helperVersion) {
  const order = compareVersions(helperVersion, requiredVersion)
  return order !== null && order >= 0
}

function manifestVersion(text, pluginId) {
  try {
    const manifest = JSON.parse(String(text || ""))
    if (String(manifest.id || "") !== String(pluginId || "")) return ""
    return String(manifest.version || "")
  } catch (_) {
    return ""
  }
}

// The oldest helper this plugin can drive, declared beside the version it
// ships with. Absent means "the shipped version", which is the rule the plugin
// followed before the field existed and the safe reading of a manifest that
// predates it.
function manifestMinHelperVersion(text, pluginId) {
  try {
    const manifest = JSON.parse(String(text || ""))
    if (String(manifest.id || "") !== String(pluginId || "")) return ""
    return String(manifest.minHelperVersion || "")
  } catch (_) {
    return ""
  }
}

// The helper's stderr lines that trace ordinary progress: discovery timings,
// selected interfaces and peers found. They go to the shell log at debug
// level. Everything else, including any line not listed here, is treated as
// a problem and keeps warning level, so a new or unexpected message is never
// quietened by mistake.
const ROUTINE_HELPER_LINES = [
  /^discovery (started|finished|cancelled|stopped): \+\d+ ms$/,
  /^initial multicast sent: \+\d+ ms$/,
  /^grace period finished: \+\d+ ms$/,
  /^HTTP fallback (started: \+\d+ ms|skipped: .*)$/,
  /^HTTP scan finished: \+\d+ ms$/,
  /^HTTP peer found: /,
  /^full subnet scan started: \+\d+ ms$/,
  /^subnets selected: /,
  /^cached candidates: /,
  /^cached probe (started|failed): /,
  /^cached peer confirmed: /,
  /^CACHE (HIT|MISS): /,
  /^peer (discovered via multicast|emitted to frontend): /,
  /^peer registered: /,
  /^interfaces selected:$/,
  /^ {2}[^ ][^>]* \([^()]*\)$/,
  /^announce: [^>]* -> sent$/,
  /^removed \d+ stale Nearby partial files$/
]

function helperLogLevel(line) {
  const text = String(line === undefined || line === null ? "" : line)
  for (let i = 0; i < ROUTINE_HELPER_LINES.length; i++) {
    if (ROUTINE_HELPER_LINES[i].test(text)) return "debug"
  }
  return "warn"
}

if (typeof module !== "undefined") module.exports = { parseLine, upsertDevice, snapshotDevices, iconFor, formatBytes, failureText, incomingMessage, incomingSummary, notificationText, plainName, notificationDue, progressSamples, progressRate, formatDuration, progressDetail, imagePreviewMode, previewableImage, fileUrl, enqueueIncoming, holdText, MAX_HELD_TEXTS, removeIncoming, currentIncoming, hasIncoming, incomingNotificationCommand, panelNotificationCommand, receivedLink, receivedTopEntry, receivedShowTarget, outgoingCommand, viewAfterOutgoing, parseShellConfig, barEntry, hasStringBarEntry, promoteStringBarEntry, receiverEnabledIn, downloadDirIn, containsHome, folderName, compareVersions, helperSatisfies, manifestVersion, manifestMinHelperVersion, helperLogLevel, MAX_DEVICES }
