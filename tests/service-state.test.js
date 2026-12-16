const assert = require("node:assert/strict")
const fs = require("node:fs")
const vm = require("node:vm")
const Model = require("../Model.js")
const strings = require("./strings-stub.js")

const source = fs.readFileSync(require.resolve("../Service.qml"), "utf8")
const manifest = JSON.parse(fs.readFileSync(require.resolve("../manifest.json"), "utf8"))

// The bar builds one widget per monitor, so anything that may exist only once
// has to live behind the `service` kind, which the shell loads a single time.
// A helper owned by the widget was started once per screen and every instance
// after the first lost the race for the LocalSend port.
assert.ok(manifest.kinds.includes("service"),
  "the helper is a singleton, so the plugin must declare a service kind")
assert.equal(manifest.entryPoints.service, "Service.qml",
  "the service kind needs an entry point for the shell to load it")
assert.match(source, /command:\s*\[root\.pluginDir \+ "\/bin\/nearby-helper-launcher"\]/,
  "the helper launcher must be spawned from the service, not from a per-monitor widget")
assert.match(source, /IpcHandler\s*\{\s*target:\s*"oma\.nearby"/,
  "the IPC target must be registered once, from the service")

// Opening a popup is per monitor even though the state behind it is not, so
// those calls are handed back to the shell to route to the focused screen.
for (const method of ["summon", "hide", "toggle"]) {
  assert.match(source, new RegExp(`summonView\\("${method}"\\)`),
    `${method} must route through the shell rather than a fixed widget instance`)
}

// A helper that is missing never reaches onExited: Quickshell drops `running`
// without an exit code, the same way the file chooser reports a missing
// command. That is the failure reinstalling actually fixes.
assert.match(source, /onRunningChanged:\s*\{[\s\S]*?if \(backend\.launched\) return/,
  "a helper that never launched must be reported from onRunningChanged")
assert.match(source, /id: backend[\s\S]*?strings\.t\("helper.unavailableDetail", \[strings\.t\("helper.retry"\), "\.\/build\.sh"\]\)/,
  "the recovery hint belongs to the unavailable-helper case")
assert.match(source, /onStarted:\s*\{[\s\S]*?backendStartupFailureCode=""[\s\S]*?backendStartupFailurePort=0/,
  "each helper attempt must discard a stale startup cause before it runs")
assert.match(source, /id: backendRestart[\s\S]*?onTriggered:[^\n]*bindBackendRunning\(\)/,
  "the retry timer must restore the Process.running binding")
assert.doesNotMatch(source, /backend\.running\s*=\s*true/,
  "a plain retry assignment would permanently remove the Process.running binding")

// The tracked repair command asks the launcher to prefetch the immutable helper into
// XDG data without modifying the plugin checkout.
assert.match(source, /command:\s*\[root\.pluginDir \+ "\/bin\/nearby-repair-helper"\]/,
  "the in-panel action must run the helper repair command")
assert.doesNotMatch(source, /install\.sh/,
  "the removed standalone installer must not remain part of the service")
assert.match(source, /id: helperUpdater[\s\S]*?onRunningChanged:\s*\{\s*\n\s*if \(running \|\| helperUpdater\.launched\) return/,
  "a repair command that never launched must be reported like a missing helper")
assert.match(source, /function finishHelperUpdate[\s\S]*?if \(!backend\.running\) bindBackendRunning\(\)/,
  "a successful update must restore the Process.running binding the mismatch shutdown wrote over")
assert.match(source, /Model\.helperSatisfies\(requiredHelperVersion, helperVersion\)/,
  "the helper is checked against the floor the manifest declares, not against an exact version")

function extractFunction(name) {
  const marker = `function ${name}(`
  const start = source.indexOf(marker)
  assert.notEqual(start, -1, `Service.qml must define ${name}`)
  const brace = source.indexOf("{", start)
  let depth = 0
  let quote = ""
  let escaped = false
  for (let index = brace; index < source.length; index++) {
    const character = source[index]
    if (quote) {
      if (escaped) escaped = false
      else if (character === "\\") escaped = true
      else if (character === quote) quote = ""
      continue
    }
    if (character === '"' || character === "'") quote = character
    else if (character === "{") depth++
    else if (character === "}" && --depth === 0) return source.slice(start, index + 1)
  }
  throw new Error(`Unterminated ${name}`)
}

// The eligibility rule is a binding, not a function, so it is pulled out of
// the source and evaluated directly. That is what covers the startup window:
// checking state after the fact would pass even if the helper had already
// bound the port.
function backendEligible(state) {
  const match = source.match(/id: backend[\s\S]*?\n\s*running:\s*([^\n]+)/)
  assert.notEqual(match, null, "Service.qml must bind the helper's running state")
  const expression = match[1].trim()
  assert.match(expression, /receiverConfigured/,
    "eligibility must depend on having read the config, not only on the receiver switch")
  return vm.runInNewContext(`(${expression})`, {root: state})
}

// configEntry is a binding too, and with the scoped shell it derives from
// effectiveShellConfig instead of shell.shellConfig. Evaluating it is what
// covers the modern host: the fallback file becomes the receiver's source.
function configEntry(state) {
  return vm.runInNewContext(`(${extractBinding("configEntry")})`, {
    Model,
    strings,
    manifestPluginId: "oma.nearby",
    shell: state.shell,
    get effectiveShellConfig() { return state.effectiveShellConfig },
  })
}

// The version floor is a binding too, so it comes out of the source rather
// than being restated. A manifest with no floor falls back to the version it
// ships with, and a test that hardcoded that fallback would not notice it
// changing under the check that depends on it.
function requiredHelperVersion(state) {
  const match = source.match(/readonly property string requiredHelperVersion:\s*([^\n]+)/)
  assert.notEqual(match, null, "Service.qml must derive the helper version floor")
  return vm.runInNewContext(`(${match[1].trim()})`, {
    minHelperVersion: state.minHelperVersion,
    pluginVersion: state.pluginVersion,
  })
}

// What the panel offers is a chain of derived bindings, and each one is pulled
// out of the source rather than restated here: they decide whether the update
// row appears and what it says, so a copy could agree with the test while
// disagreeing with the plugin.
function extractBinding(name) {
  const match = source.match(new RegExp(
    `readonly property \\w+ ${name}:\\s*([\\s\\S]*?)(?=\\n\\s*(?://|readonly property|property |function |[A-Z]\\w*\\s*\\{))`))
  assert.notEqual(match, null, `Service.qml must bind ${name}`)
  return match[1].trim()
}

function helperDerived(state) {
  const scope = {
    Model,
    strings,
    helperVersion: state.helperVersion,
    pluginVersion: state.pluginVersion,
    minHelperVersion: state.minHelperVersion,
    helperMissing: state.helperMissing,
    backendStartupFailureCode: state.backendStartupFailureCode,
    backendVersionMismatch: state.backendVersionMismatch,
    requiredHelperVersion: requiredHelperVersion(state),
  }
  for (const name of ["helperUpdateOffered", "helperUpdateDetail"]) {
    scope[name] = vm.runInNewContext(`(${extractBinding(name)})`, scope)
  }
  return scope
}

const functionNames = [
  "summonView", "viewOpened", "viewClosed", "notificationNeeded",
  "send", "utf8ByteLength", "bindBackendRunning", "canPersistSettings", "reportSettingsNotSaved", "persistReceiverEnabled", "persistSettings", "downloadDirChangeBusy", "setDownloadDir", "useDownloads", "restartBackend", "toggleReceiver", "finishReceiverShutdown",
  "startDiscovery", "forceFullDiscovery", "stopDiscovery", "chooseDevice", "clearTarget",
  "openIncomingPinSettings", "beginIncomingPinEdit", "requestDisableIncomingPin",
  "cancelIncomingPinSettings", "submitIncomingPin", "confirmDisableIncomingPin",
  "failWith", "cancelOutgoing", "failTextCopy", "noteTextCopied",
  "clearPendingOutgoing", "dispatchPendingOutgoing", "beginOutgoing", "retryWithPin",
  "showPinPrompt", "cancelPin", "acceptIncoming", "declineIncoming", "cancelIncoming", "showIncomingRequest", "showReceivedResult", "notifyFinished", "showReceivedInFolder", "noteProgress", "resetProgressRate",
  "finishIncoming", "finishOutgoing", "noteDiscoveryStatus", "openReceivedLink", "offerReceivedFile", "probeReceivedFile", "fileTypeProbed", "previewReceivedFile", "previewMade", "promoteQueuedText", "showQueuedText", "finishText", "finishTerminal",
  "handleBackendExit", "handleEvent",
  "reportFailure", "startHelperUpdate", "handleUpdaterEvent", "finishHelperUpdate",
]

function engine(initial = {}) {
  const sent = []
  const cursors = []
  const notified = []
  const signals = {pinCleared: 0, pinFocusRequested: 0, incomingPinCleared: 0, incomingPinFocusRequested: 0, focusRestoreRequested: 0}
  const context = {
    Model,
    strings,
    Date: {now: () => 1000},
    Quickshell: {execDetached: command => notified.push(command)},
    Qt: {binding: callback => ({callback})},
    backend: {running: true, write: line => sent.push(JSON.parse(line))},
    backendRestart: {attempts: 0, interval: 0, restart: () => {}, stop: () => {}},
    receiverShutdownFallback: {stop: () => {}, restart: () => {}},
    // Views own their cursor and PIN field, so the engine only signals at them.
    cursorRequested: index => cursors.push(index),
    pinCleared: () => { signals.pinCleared++ },
    pinFocusRequested: () => { signals.pinFocusRequested++ },
    incomingPinCleared: () => { signals.incomingPinCleared++ },
    incomingPinFocusRequested: () => { signals.incomingPinFocusRequested++ },
    focusRestoreRequested: () => { signals.focusRestoreRequested++ },
    shell: null,
    fileShellConfig: null,
    moduleEntryId: "oma.nearby",
    manifestPluginId: "oma.nearby",
    pluginSettings: {},
    downloadDir: "",
    homeDir: "/home/someone",
    saveDirectory: "",
    restartPending: false,
    receiverConfigured: true,
    openViewCount: 1,
    anyViewOpen: true,
    shutdownPending: false,
    pluginVersion: "1.0.4",
    minHelperVersion: "",
    helperVersion: "",
    helperMissing: false,
    helperUpdating: false,
    helperUpdateInstalled: false,
    helperUpdateStatus: "",
    helperUpdateError: "",
    helperUpdater: {running: false, launched: false},
    backendVersionMismatch: false,
    backendStartupFailureCode: "",
    backendStartupFailurePort: 0,
    backendReady: true,
    backendAcceptedThisRun: true,
    receiverEnabled: true,
    discoveryActive: false,
    devices: [],
    selectedDevice: {fingerprint: "phone", alias: "Phone"},
    viewState: "target",
    statusText: "",
    errorText: "",
    incomingQueue: [],
    incomingText: "",
    incomingTextSender: "",
    incomingTextPending: false,
    incomingTextQueue: [],
    lastReceivedPath: "",
    receivedSession: "",
    receivedFileCount: 0,
    receivedFile: "",
    receivedFileType: "",
    receivedPreview: "",
    receivedTop: "",
    receivedTopMixed: false,
    receivedShowPath: "",
    receivedShowMode: "",
    receivedSummary: "",
    sentSummary: "",
    pluginDir: "/plugin",
    transferWasOutgoing: false,
    fileTypeProbe: {running: false, path: ""},
    previewMaker: {running: false, path: ""},
    progress: 0,
    rateSamples: [],
    lastEndedIncomingSession: "",
    lastIncomingNotification: null,
    progressDetail: "",
    transferName: "",
    transferPeer: "",
    activeIncomingSession: "",
    outgoingTransferId: "",
    pendingOutgoing: null,
    pinError: "",
    incomingPinEnabled: false,
    incomingPinUpdating: false,
    pendingIncomingPinEnabled: null,
    incomingPinError: "",
    transferSequence: 0,
    maxOutgoingTextBytes: 1024 * 1024,
    maxOutgoingCommandBytes: 2 * 1024 * 1024,
    ...initial,
  }
  Object.defineProperty(context, "incoming", {get() { return Model.currentIncoming(context.incomingQueue) }})
  Object.defineProperty(context, "requiredHelperVersion", {
    enumerable: true,
    get() { return requiredHelperVersion(context) },
  })
  Object.defineProperty(context, "hasLegacyShellConfig", {
    enumerable: true,
    get() { return !!(context.shell && context.shell.shellConfig) },
  })
  Object.defineProperty(context, "effectiveShellConfig", {
    enumerable: true,
    get() { return context.hasLegacyShellConfig ? context.shell.shellConfig : context.fileShellConfig },
  })
  for (const derived of ["helperUpdateOffered", "helperUpdateDetail"]) {
    Object.defineProperty(context, derived, {
      enumerable: true,
      get() { return helperDerived(context)[derived] },
    })
  }
  vm.createContext(context)
  vm.runInContext(functionNames.map(extractFunction).join("\n"), context)
  context.sent = sent
  context.cursors = cursors
  context.notified = notified
  context.signals = signals
  return context
}

// An incoming-transfer notification goes through a small bash wrapper that
// adds the click action and falls back to the plain notification. Unwrap it
// so the assertions below read the notification helper's own arguments.
function notificationArgs(command) {
  const argv = Array.from(command)
  return argv[0] === "bash" ? ["omarchy-notification-send", ...argv.slice(5)] : argv
}

function notificationTitles(state) {
  return state.notified
    .map(notificationArgs)
    .filter(command => command[0] === "omarchy-notification-send")
    .map(command => command[5])
}

function notificationCommands(state) {
  return state.notified.map(notificationArgs)
}

{
  const exact = engine()
  exact.beginOutgoing({kind: "text", device: exact.selectedDevice, text: "x".repeat(1024 * 1024)})
  assert.equal(exact.sent.length, 1, "text at the byte limit must be sent")

  const oversized = engine()
  oversized.beginOutgoing({kind: "text", device: oversized.selectedDevice, text: "x".repeat(1024 * 1024 + 1)})
  assert.equal(oversized.sent.length, 0, "text above the byte limit must not reach the helper")
  assert.equal(oversized.pendingOutgoing, null)
  assert.match(oversized.errorText, /maximum 1 MiB/)

  assert.equal(exact.utf8ByteLength("ñ".repeat(512 * 1024)), 1024 * 1024,
    "the UI limit must count UTF-8 bytes rather than JavaScript code units")
  assert.equal(exact.utf8ByteLength("😀"), 4,
    "a surrogate pair must count as one four-byte UTF-8 scalar")
}

{
  // A retry must reinstall the declarative Process.running binding. Assigning
  // a plain true removes it, so a later OFF -> ON toggle cannot start the
  // helper after a port conflict has exhausted the retry budget.
  const state = engine({backend: {running: false, write: () => {}}})
  state.root = state
  state.bindBackendRunning()
  assert.equal(typeof state.backend.running.callback, "function")
  assert.equal(state.backend.running.callback(), true)
  state.receiverEnabled = false
  assert.equal(state.backend.running.callback(), false)
  state.receiverEnabled = true
  assert.equal(state.backend.running.callback(), true,
    "the restored binding must make OFF -> ON eligible to start again")
}

// A source-only update moves the plugin ahead of a helper that can still be
// driven. That used to stop the plugin dead on every release; the floor is
// what keeps a compatible helper working.
{
  const state = engine({
    pluginVersion: "1.1.0", minHelperVersion: "1.0.6", backendReady: false, viewState: "nearby",
  })
  state.handleEvent({event: "ready", helperVersion: "1.0.7"})
  assert.equal(state.backendVersionMismatch, false)
  assert.equal(state.backendReady, true, "a helper above the floor must keep working after a source update")
  assert.equal(state.sent.some(command => command.command === "shutdown"), false)
}

// Below the floor is still a stop, and the message has to name both versions:
// "run the installer again" was the old text and it did not say what was wrong.
//
// The hero renders statusText uppercased and letterspaced, so it gets a label
// and the body gets the sentence. Assigning the sentence to both is what made
// the popup print the same text twice, once cropped mid-word.
{
  const state = engine({
    pluginVersion: "1.1.0", minHelperVersion: "1.1.0", backendReady: false, viewState: "nearby",
  })
  state.handleEvent({event: "ready", helperVersion: "1.0.7"})
  assert.equal(state.backendVersionMismatch, true)
  assert.equal(state.backendReady, false)
  assert.deepEqual(state.sent.at(-1), {command: "shutdown"})
  assert.match(state.errorText, /1\.1\.0/)
  assert.match(state.errorText, /1\.0\.7/)
  assert.equal(state.statusText, "Helper out of date")
  assert.notEqual(state.statusText, state.errorText,
    "the hero label and the body detail must not be the same string")
  assert.ok(state.statusText.length <= 24,
    `the hero label must fit uppercased and letterspaced, got ${state.statusText.length} characters`)
}

// Whatever a failure path sets, the label has to survive the hero's transform.
for (const [name, setup] of [
  ["port conflict", {backendStartupFailureCode: "receiver_port_in_use", backendStartupFailurePort: 53317}],
  ["invalid settings", {backendStartupFailureCode: "receiver_security_settings_invalid"}],
  ["generic startup failure", {backendStartupFailureCode: ""}],
]) {
  const state = engine({
    backendAcceptedThisRun: false,
    backendRestart: {attempts: 4, interval: 0, restart: () => {}, stop: () => {}},
    backend: {running: false, write: () => {}},
    ...setup,
  })
  state.root = state
  state.handleBackendExit(1)
  assert.ok(state.statusText.length <= 26,
    `${name} label must fit the hero, got ${state.statusText.length} characters: ${state.statusText}`)
}

// Same rule for the other failures that reach the hero. The port conflict was
// the worst of them: 150 characters of advice cropped down to a fragment.
{
  const state = engine({
    backendAcceptedThisRun: false, backendRestart: {attempts: 4, interval: 0, restart: () => {}, stop: () => {}},
    backendStartupFailureCode: "receiver_port_in_use", backendStartupFailurePort: 53317,
    backend: {running: false, write: () => {}},
  })
  state.root = state
  state.handleBackendExit(1)
  assert.equal(state.statusText, "Port 53317 in use")
  assert.match(state.errorText, /Another LocalSend receiver/)
  assert.notEqual(state.statusText, state.errorText)
}

{
  const state = engine({
    backendAcceptedThisRun: false, backendRestart: {attempts: 4, interval: 0, restart: () => {}, stop: () => {}},
    backendStartupFailureCode: "receiver_security_settings_invalid",
    backend: {running: false, write: () => {}},
  })
  state.root = state
  state.handleBackendExit(1)
  assert.equal(state.statusText, "Security settings invalid")
  assert.match(state.errorText, /settings\.json/)
}

// The detail line is the only place the versions are stated, so the panel can
// drop the copies it used to print above and below it.
{
  const state = engine({pluginVersion: "1.1.0", minHelperVersion: "1.1.0", helperVersion: "1.0.7", backendVersionMismatch: true})
  assert.equal(state.helperUpdateDetail, "Needs helper 1.1.0 · installed 1.0.7")
}
{
  const state = engine({pluginVersion: "1.1.0", helperMissing: true})
  assert.equal(state.helperUpdateDetail, "The helper binary is missing.")
}
{
  const state = engine({pluginVersion: "1.1.0", minHelperVersion: "1.0.0", helperVersion: "1.0.7"})
  assert.equal(state.helperUpdateOffered, false,
    "independent plugin and helper versions must not create a false update")
  assert.equal(state.helperUpdateDetail, "")
}
{
  const state = engine({pluginVersion: "1.1.1-dev", minHelperVersion: "1.1.0", helperVersion: "1.1.0"})
  assert.equal(state.helperUpdateOffered, false,
    "a compatible helper must not offer an impossible optional update for a development checkout")
}
{
  const state = engine({
    pluginVersion: "1.1.1-dev", minHelperVersion: "1.1.1-dev", helperVersion: "1.1.0",
    backendVersionMismatch: true,
  })
  assert.equal(state.helperUpdateOffered, true,
    "an incompatible helper must still expose the recovery UI on a development checkout")
  assert.match(state.helperUpdateDetail, /Needs helper 1\.1\.1-dev/)
}

// No floor declared reads as the shipped version, which is the rule the plugin
// followed before the field existed.
{
  const state = engine({pluginVersion: "1.1.0", minHelperVersion: "", backendReady: false})
  assert.equal(state.requiredHelperVersion, "1.1.0")
  state.handleEvent({event: "ready", helperVersion: "1.0.7"})
  assert.equal(state.backendVersionMismatch, true)
}

// A helper ahead of the plugin is not a reason to refuse to start.
{
  const state = engine({
    pluginVersion: "1.1.0", minHelperVersion: "1.1.0", backendReady: false, viewState: "nearby",
  })
  state.handleEvent({event: "ready", helperVersion: "1.2.0"})
  assert.equal(state.backendVersionMismatch, false)
  assert.equal(state.backendReady, true)
}

// A helper that reports nothing readable is not one to trust with a transfer.
{
  const state = engine({pluginVersion: "1.1.0", minHelperVersion: "1.0.6", backendReady: false})
  state.handleEvent({event: "ready", helperVersion: ""})
  assert.equal(state.backendVersionMismatch, true)
}

{
  const state = engine({
    pluginVersion: "1.1.0", minHelperVersion: "1.1.0", backendReady: false,
    backendVersionMismatch: true, errorText: "Nearby needs helper 1.1.0. Installed: 1.0.7.",
    backend: {running: false, write: () => {}},
  })
  state.root = state

  state.startHelperUpdate()
  assert.equal(state.helperUpdating, true)
  assert.equal(state.helperUpdater.running, true)
  state.startHelperUpdate()
  assert.equal(state.helperUpdater.launched, false,
    "a second press while the repair runs must not start another download")

  state.handleUpdaterEvent({event: "step", code: "preparing"})
  assert.equal(state.helperUpdateStatus, "Preparing…")

  state.handleUpdaterEvent({event: "done", version: "1.1.0"})
  state.finishHelperUpdate(0)
  assert.equal(state.helperUpdating, false)
  assert.equal(state.backendVersionMismatch, false)
  assert.equal(state.helperUpdateError, "")
  assert.equal(state.errorText, "")
  assert.equal(typeof state.backend.running.callback, "function",
    "the restored binding is what starts the helper the update just installed")
  assert.equal(state.backend.running.callback(), true)
}

// A failed prefetch leaves the previous cache state in place, so the plugin
// must stay in the state that says so rather than pretending it is repaired.
{
  const state = engine({
    pluginVersion: "1.1.0", minHelperVersion: "1.1.0", backendReady: false,
    backendVersionMismatch: true, backend: {running: false, write: () => {}},
  })
  state.root = state
  state.startHelperUpdate()
  state.handleUpdaterEvent({event: "failed", message: "Download of the v1.1.0 helper failed"})
  state.finishHelperUpdate(1)
  assert.equal(state.helperUpdating, false)
  assert.equal(state.helperUpdateError, strings.t("helper.updateFailed"))
  assert.equal(state.backendVersionMismatch, true)
  assert.equal(state.backend.running, false, "a failed update must not try to start the old helper again")
}

// Preserve the historical tolerance for a late process exit after a reported
// success. The verified cache is authoritative once the done event arrives.
{
  const state = engine({
    pluginVersion: "1.1.0", minHelperVersion: "1.1.0", backendReady: false,
    backendVersionMismatch: true, backend: {running: false, write: () => {}},
  })
  state.root = state
  state.startHelperUpdate()
  state.handleUpdaterEvent({event: "done", version: "1.1.0"})
  state.finishHelperUpdate(143)
  assert.equal(state.helperUpdateError, "")
  assert.equal(state.backendVersionMismatch, false)
  assert.equal(typeof state.backend.running.callback, "function")
}

// A repair command that dies without reporting anything still has to say something.
{
  const state = engine({pluginVersion: "1.1.0", backend: {running: false, write: () => {}}})
  state.root = state
  state.startHelperUpdate()
  state.finishHelperUpdate(1)
  assert.equal(state.helperUpdateError, "Nearby could not update the helper.")
}

function incoming(requestId, sender = requestId) {
  return {event: "incoming_request", requestId, sender, files: [{name: `${requestId}.txt`}], total: 1}
}

{
  const state = engine({viewState: "nearby"})
  state.handleEvent({event: "incoming_pin_state", enabled: false})
  assert.equal(state.incomingPinEnabled, false)
  state.openIncomingPinSettings()
  assert.equal(state.viewState, "incoming_pin_settings")
  state.beginIncomingPinEdit()
  assert.equal(state.viewState, "incoming_pin_edit")

  state.submitIncomingPin("bad pin")
  assert.equal(state.sent.some(command => command.command === "set_incoming_pin"), false)
  assert.match(state.incomingPinError, /1–64/)
  assert.ok(state.signals.incomingPinFocusRequested > 0)

  state.submitIncomingPin("Abc-_.~09")
  assert.deepEqual(state.sent.at(-1), {command: "set_incoming_pin", pin: "Abc-_.~09"})
  assert.equal(state.incomingPinUpdating, true)
  assert.equal(Object.hasOwn(state, "incomingPin"), false,
    "the service must never retain a readable copy of the submitted PIN")
  state.handleEvent({event: "incoming_pin_state", enabled: true})
  assert.equal(state.incomingPinEnabled, true)
  assert.equal(state.incomingPinUpdating, false)
  assert.equal(state.viewState, "incoming_pin_settings")
  assert.ok(state.signals.incomingPinCleared > 0)

  state.requestDisableIncomingPin()
  assert.equal(state.viewState, "incoming_pin_disable")
  state.confirmDisableIncomingPin()
  assert.deepEqual(state.sent.at(-1), {command: "disable_incoming_pin"})
  state.handleEvent({event: "incoming_pin_state", enabled: false})
  assert.equal(state.incomingPinEnabled, false)
}

{
  const state = engine({viewState: "incoming_pin_edit"})
  state.submitIncomingPin("Safe-1")
  state.handleEvent({event: "incoming_pin_update_failed", message: "Unable to update incoming PIN"})
  assert.equal(state.incomingPinUpdating, false)
  assert.equal(state.pendingIncomingPinEnabled, null)
  assert.equal(state.incomingPinError, "Unable to update incoming PIN")
  assert.ok(state.signals.incomingPinCleared > 0)
}

{
  const state = engine({
    backendReady: false,
    viewState: "incoming_pin_settings",
    incomingPinEnabled: true,
  })
  state.beginIncomingPinEdit()
  state.requestDisableIncomingPin()
  state.submitIncomingPin("Safe-1")
  state.confirmDisableIncomingPin()
  assert.equal(state.viewState, "incoming_pin_settings")
  assert.equal(state.incomingPinUpdating, false)
  assert.equal(state.sent.length, 0,
    "receiver security controls must not queue an update while the helper is unavailable")
}

{
  const state = engine({viewState: "incoming_pin_edit"})
  const before = state.signals.incomingPinCleared
  state.handleEvent(incoming("authenticated"))
  assert.equal(state.viewState, "incoming")
  assert.ok(state.signals.incomingPinCleared > before,
    "an incoming request that preempts PIN settings must clear the local secret field")
}

{
  const state = engine({viewState: "incoming_pin_edit"})
  state.submitIncomingPin("Safe-1")
  state.handleEvent(incoming("raced"))
  state.handleEvent({event: "incoming_pin_state", enabled: true})
  assert.equal(state.viewState, "incoming",
    "a late PIN-save confirmation must not hide an incoming transfer that preempted settings")
  assert.equal(state.incoming.requestId, "raced")
}

{
  const state = engine({viewState: "incoming_pin_edit"})
  const before = state.signals.incomingPinCleared
  state.handleEvent({event: "incoming_text", sessionId: "text", sender: "Alice", text: "hello"})
  assert.equal(state.viewState, "text")
  assert.ok(state.signals.incomingPinCleared > before,
    "incoming text that preempts PIN settings must clear the local secret field")
}

// A desktop notification exists to reach a user who is not looking at the
// panel. Raised while the panel is open on the very request it announces, it is
// a duplicate the user has to dismiss on top of answering the prompt.
{
  const state = engine({viewState: "nearby", openViewCount: 1, anyViewOpen: true})
  state.handleEvent(incoming("visible"))
  assert.equal(state.viewState, "incoming")
  assert.deepEqual(notificationTitles(state), [],
    "a panel already showing the request must not also raise a notification")
}

{
  const state = engine({viewState: "nearby", openViewCount: 0, anyViewOpen: false})
  state.handleEvent(incoming("unseen", "Alice"))
  assert.deepEqual(notificationCommands(state), [[
    "omarchy-notification-send", "--app-name", "Nearby",
    "--urgency", "normal",
    "Incoming transfer", "From Alice: unseen.txt",
  ]], "an incoming transfer must keep its identity and contents through Omarchy's notification helper")
  assert.deepEqual(notificationTitles(state), ["Incoming transfer"],
    "a closed panel is the case the notification exists for")
  assert.deepEqual(Array.from(state.notified[0]), Model.incomingNotificationCommand("unseen", [
    "--app-name", "Nearby", "--urgency", "normal", "Incoming transfer", "From Alice: unseen.txt",
  ]), "clicking an incoming-transfer notification must ask the service to show that request")
}

// Open is not the same as displayed. A request that arrives while the panel is
// busy is queued rather than shown, so going quiet would drop it silently.
for (const busy of ["sending", "receiving", "pin"]) {
  const state = engine({viewState: busy, anyViewOpen: true})
  state.handleEvent(incoming("held"))
  assert.equal(state.viewState, busy)
  assert.deepEqual(notificationTitles(state), ["Incoming transfer"],
    `a request held behind ${busy} is not on screen and still has to be announced`)
}

// The panel shows the head of the queue, so a second request is not visible
// either even though the view is already the incoming one.
{
  const state = engine({viewState: "nearby", anyViewOpen: true})
  state.handleEvent(incoming("first"))
  state.handleEvent(incoming("second"))
  assert.equal(state.incoming.requestId, "first")
  assert.deepEqual(notificationTitles(state), ["Incoming transfer"],
    "only the request queued behind the displayed one may notify")
}

// Received text follows the same rule.
{
  const state = engine({viewState: "nearby", anyViewOpen: true})
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "hello"})
  assert.equal(state.viewState, "text")
  assert.deepEqual(notificationTitles(state), [],
    "a panel already showing the text must not also raise a notification")
}

{
  const state = engine({viewState: "nearby", anyViewOpen: false})
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "hello"})
  assert.deepEqual(notificationCommands(state), [[
    "omarchy-notification-send", "--app-name", "Nearby",
    "--urgency", "normal",
    "Text received", "From Alice",
  ]], "received text must keep its identity and contents through Omarchy's notification helper")
  assert.equal(state.notified[0][0], "omarchy-notification-send",
    "received text has no request to reopen, so its notification keeps no click action")
  assert.deepEqual(notificationTitles(state), ["Text received"])
}

// The click action of an incoming-transfer notification only opens the panel,
// and only while the request it announced is still pending. A click after it
// expired, was declined or accepted, or from the notification history, must do
// nothing rather than open a panel about something that is gone.
{
  const summoned = []
  const shell = {summon: (id, args) => { summoned.push([id, args]); return true }}
  const state = engine({viewState: "nearby", anyViewOpen: false, openViewCount: 0, shell})
  state.handleEvent(incoming("first"))
  state.handleEvent(incoming("second"))
  assert.equal(state.showIncomingRequest("second"), "ok",
    "a request still queued behind another is pending and must open the panel")
  assert.equal(state.showIncomingRequest("first"), "ok")
  assert.deepEqual(summoned, [["oma.nearby", "{}"], ["oma.nearby", "{}"]])
  assert.deepEqual(state.sent, [], "showing a request must never accept or decline it")

  summoned.length = 0
  state.handleEvent({event: "incoming_expired", requestId: "first"})
  assert.equal(state.showIncomingRequest("first"), "expired")
  state.declineIncoming()
  assert.equal(state.showIncomingRequest("second"), "expired")
  assert.equal(state.showIncomingRequest("never-seen"), "expired")
  assert.equal(state.showIncomingRequest(""), "expired")
  assert.deepEqual(summoned, [], "a request that is gone must not open the panel")

  state.handleEvent(incoming("third"))
  state.acceptIncoming()
  state.handleEvent({event: "incoming_accepted", requestId: "third"})
  assert.equal(state.showIncomingRequest("third"), "expired")
  assert.deepEqual(summoned, [], "an accepted request is no longer pending")
}

assert.match(source, /IpcHandler\s*\{[\s\S]*?function showRequest\(requestId: string\): string \{ return root\.showIncomingRequest\(requestId\) \}/,
  "the notification's click action reaches the service through the oma.nearby IPC target")

// omarchy-notification-send takes options before and after its positionals and
// treats a description that looks like one of its options (`--image=…`,
// `--urgency=…`, `--exec`) as that option, and the shell renders the body as
// StyledText. A peer alias or file name must therefore never start the body or
// reach it as markup.
{
  const hostile = ["--image=http://192.0.2.1/x?", "--urgency=bogus", "--exec", "-g",
    "<a href=\"http://192.0.2.1\">Alice</a>", "<font size=\"7\">Alice</font> & co"]
  for (const sender of hostile) {
    for (const event of [
      incoming("hostile-" + hostile.indexOf(sender), sender),
      {event: "incoming_request", requestId: "named-" + hostile.indexOf(sender), sender: "Bob",
        files: [{id: "1", name: sender, size: 1}], total: 1},
      {event: "incoming_text", sender, text: "hello"},
    ]) {
      const state = engine({viewState: "sending", anyViewOpen: false})
      state.handleEvent(event)
      const commands = notificationCommands(state)
      assert.equal(commands.length, 1)
      const [, , , , , headline, body] = commands[0]
      assert.ok(headline === "Incoming transfer" || headline === "Text received")
      assert.match(body, /^From /, `a notification body must start with fixed text, got ${JSON.stringify(body)}`)
      assert.doesNotMatch(body, /[<>]|&(?!amp;|lt;|gt;)/,
        `remote text must reach the notification body escaped, got ${JSON.stringify(body)}`)
      assert.equal(commands[0].length, 7, "remote text must stay a single argument")
    }
  }
  assert.equal(Model.notificationText("<b>A & B</b>"), "&lt;b&gt;A &amp; B&lt;/b&gt;")
}

// Its held case is an outgoing transfer in flight: the text is kept until the
// send finishes instead of being shown, so the open panel does not cover it.
{
  const state = engine({
    viewState: "sending",
    anyViewOpen: true,
    pendingOutgoing: {kind: "text", device: {fingerprint: "phone"}, text: "outgoing"},
  })
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "deferred"})
  assert.equal(state.incomingTextPending, true)
  assert.deepEqual(notificationTitles(state), ["Text received"],
    "text deferred behind an outgoing transfer is not on screen and still has to be announced")
}

{
  const state = engine()
  state.handleEvent(incoming("a"))
  state.handleEvent(incoming("b"))
  state.declineIncoming()
  assert.deepEqual(state.incomingQueue.map(item => item.requestId), ["b"])
  assert.equal(state.incoming.requestId, "b")
  assert.equal(state.viewState, "incoming")
}

{
  const state = engine()
  state.handleEvent(incoming("a"))
  state.handleEvent(incoming("b"))
  state.handleEvent({event: "incoming_expired", requestId: "a"})
  assert.equal(state.incoming.requestId, "b")
  assert.equal(state.viewState, "incoming")
  state.handleEvent({event: "incoming_expired", requestId: "unknown"})
  assert.equal(state.incoming.requestId, "b")
}

{
  const state = engine()
  state.handleEvent(incoming("a"))
  state.acceptIncoming()
  assert.equal(state.viewState, "receiving")
  state.handleEvent({event: "incoming_expired", requestId: "a"})
  assert.notEqual(state.viewState, "receiving",
    "an expired approval must not leave the UI waiting for a receive session that cannot start")
  assert.equal(state.activeIncomingSession, "")
}

{
  const state = engine()
  state.handleEvent(incoming("a"))
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "one"})
  const transferId = state.outgoingTransferId
  state.handleEvent({event: "outgoing_preparing", transferId, name: "message.txt", target: "Phone"})
  state.handleEvent({event: "outgoing_done", transferId})
  assert.equal(state.incoming.requestId, "a")
  assert.equal(state.viewState, "incoming")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "original"})
  const firstId = state.outgoingTransferId
  state.handleEvent({event: "outgoing_pin_required", transferId: firstId})
  state.handleEvent(incoming("a"))
  state.retryWithPin("000000")
  const retryId = state.outgoingTransferId
  state.handleEvent({event: "outgoing_invalid_pin", transferId: retryId})
  state.handleEvent(incoming("b"))
  state.retryWithPin("123456")
  assert.equal(state.sent.at(-1).text, "original")
  assert.equal(state.sent.at(-1).pin, "123456")
  assert.deepEqual(state.incomingQueue.map(item => item.requestId), ["a", "b"])
  state.handleEvent({event: "incoming_expired", requestId: "a"})
  assert.equal(state.viewState, "sending")
  assert.equal(state.pendingOutgoing.text, "original")
  assert.equal(state.incoming.requestId, "b")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "only once"})
  state.handleEvent({event: "outgoing_pin_required", transferId: state.outgoingTransferId})
  state.retryWithPin("123456")
  state.retryWithPin("123456")
  assert.equal(state.sent.filter(command => command.pin === "123456").length, 1,
    "a repeated submit while a PIN retry is active must not dispatch a duplicate")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "no pin"})
  state.handleEvent({event: "outgoing_pin_required", transferId: state.outgoingTransferId})
  const before = state.sent.length
  state.retryWithPin("")
  assert.equal(state.sent.length, before, "an empty PIN must not dispatch a transfer")
  assert.equal(state.pinError, "Enter the receiver PIN")
  assert.ok(state.signals.pinFocusRequested > 0,
    "an empty PIN must ask the open view to focus its own input")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "cancel retry"})
  state.handleEvent({event: "outgoing_pin_required", transferId: state.outgoingTransferId})
  state.retryWithPin("123456")
  const retryId = state.outgoingTransferId
  state.cancelPin()
  assert.deepEqual(state.sent.filter(command => command.command === "cancel_outgoing"),
    [{command: "cancel_outgoing", transfer_id: retryId}],
    "leaving PIN while its retry is in flight must cancel that helper transfer exactly once")
  assert.equal(state.pendingOutgoing, null)
  assert.equal(state.outgoingTransferId, "")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "keep me"})
  state.handleEvent({event: "outgoing_pin_required", transferId: state.outgoingTransferId})
  const pending = state.pendingOutgoing
  state.viewClosed()
  assert.equal(state.discoveryActive, false, "the last view closing must stop discovery")
  assert.equal(state.pendingOutgoing, pending, "closing a popup must leave a PIN retry pending")
  assert.equal(state.viewState, "pin")
}

{
  // Discovery follows the popup, and there is one popup per monitor, so it may
  // only stop once the last of them has closed.
  const state = engine({openViewCount: 0, viewState: "nearby", discoveryActive: false})
  state.viewOpened()
  state.viewOpened()
  assert.equal(state.discoveryActive, true)
  state.viewClosed()
  assert.equal(state.discoveryActive, true,
    "one monitor closing must not stop discovery while another popup is open")
  state.viewClosed()
  assert.equal(state.discoveryActive, false)
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "pending"})
  const transferId = state.outgoingTransferId
  state.handleEvent({event: "outgoing_pin_required", transferId})
  state.handleEvent({event: "incoming_cancelled", sessionId: "unknown"})
  state.handleEvent({event: "incoming_failed", sessionId: "unknown", message: "late"})
  assert.equal(state.viewState, "pin")
  assert.equal(state.pendingOutgoing.text, "pending")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "outgoing"})
  const transferId = state.outgoingTransferId
  state.handleEvent({event: "outgoing_preparing", transferId, name: "message.txt", target: "Phone"})
  state.handleEvent({event: "incoming_cancelled", sessionId: "unknown"})
  assert.equal(state.viewState, "sending")
  assert.equal(state.outgoingTransferId, transferId)
  state.handleEvent({event: "outgoing_done", transferId: "old"})
  assert.equal(state.outgoingTransferId, transferId)
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "outgoing"})
  const transferId = state.outgoingTransferId
  state.handleEvent({event: "outgoing_pin_required", transferId})
  state.handleEvent({event: "incoming_text", sessionId: "incoming-text", sender: "Alice", text: "hello"})
  assert.equal(state.viewState, "pin", "incoming text must not hide an unrelated PIN prompt")
  assert.ok(state.pendingOutgoing)
  state.handleEvent({event: "outgoing_done", transferId: "old"})
  assert.equal(state.viewState, "pin")
  state.retryWithPin("123456")
  const retryId = state.outgoingTransferId
  state.handleEvent({event: "outgoing_done", transferId: retryId})
  assert.equal(state.viewState, "text", "deferred incoming text must become accessible after outgoing completion")
  assert.equal(state.incomingText, "hello")
}

{
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent({event: "incoming_cancelled", sessionId: "session-a"})
  assert.equal(state.viewState, "error")
  assert.equal(state.activeIncomingSession, "")
  state.handleEvent({event: "incoming_done", sessionId: "session-a"})
  assert.equal(state.viewState, "error", "late terminal events must not resurrect a completed session")
}

{
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent({event: "incoming_progress", sessionId: "a", name: "a.txt", sender: "Alice", bytes: 1, total: 2})
  state.handleEvent({event: "incoming_cancelled", sessionId: "a"})
  state.handleEvent({event: "incoming_progress", sessionId: "a", name: "a.txt", sender: "Alice", bytes: 2, total: 2})
  assert.equal(state.activeIncomingSession, "", "late progress must not resurrect cancelled incoming A")
  assert.equal(state.viewState, "error")
}

{
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent({event: "incoming_progress", sessionId: "b", name: "b.txt", sender: "Bob", bytes: 1, total: 2})
  state.handleEvent({event: "incoming_progress", sessionId: "a", name: "a.txt", sender: "Alice", bytes: 2, total: 2})
  assert.equal(state.activeIncomingSession, "b")
  assert.equal(state.transferName, "b.txt")
}

// One received file is offered for preview and copy once its result is on
// screen, and its type is asked of the file rather than of the sender.
function received(sessionId, path) {
  return {event: "file_received", sessionId, path, name: path.slice(path.lastIndexOf("/") + 1), sender: "Phone", size: 1}
}
// The probe command exiting, the way Quickshell reports it: running is false
// again by the time the handler is called.
function probeExits(state, code, type) {
  state.fileTypeProbe.running = false
  state.fileTypeProbed(code, type)
}
{
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent(received("a", "/home/someone/Downloads/photo.jpg"))
  assert.equal(state.receivedFile, "", "a file is not offered while its session is still running")
  state.handleEvent({event: "incoming_done", sessionId: "a"})
  assert.equal(state.viewState, "success")
  assert.equal(state.receivedFile, "/home/someone/Downloads/photo.jpg")
  assert.equal(state.fileTypeProbe.path, "/home/someone/Downloads/photo.jpg")
  assert.equal(state.fileTypeProbe.running, true)
  assert.equal(state.receivedFileType, "", "nothing is previewable until the probe has answered")
  assert.equal(state.cursors.at(-1), 1, "Copy, under the folder row, is the default action for a received file")
  assert.equal(state.receivedShowPath, "/home/someone/Downloads/photo.jpg")
  assert.equal(state.receivedShowMode, "item", "one received file is selected in its folder")
}
{
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent(received("a", "/home/someone/Downloads/one.jpg"))
  state.handleEvent(received("a", "/home/someone/Downloads/two.jpg"))
  state.handleEvent({event: "incoming_done", sessionId: "a"})
  assert.equal(state.viewState, "success")
  assert.equal(state.receivedFile, "", "a session of several files keeps the plain result")
  assert.equal(state.fileTypeProbe.running, false)
}
{
  // The count belongs to the session: an earlier receive must not make the
  // next single file look like the second of two.
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent(received("a", "/home/someone/Downloads/first.jpg"))
  state.handleEvent({event: "incoming_done", sessionId: "a"})
  state.viewState = "receiving"
  state.handleEvent(received("b", "/home/someone/Downloads/second.png"))
  state.handleEvent({event: "incoming_done", sessionId: "b"})
  assert.equal(state.receivedFile, "/home/someone/Downloads/second.png")

  // The probe for the first file is still running, as Quickshell leaves it
  // until the command exits. Its answer belongs to a file that is no longer
  // shown, and the second file must still get a probe of its own.
  assert.equal(state.fileTypeProbe.path, "/home/someone/Downloads/first.jpg")
  probeExits(state, 0, "image/jpeg")
  assert.equal(state.receivedFileType, "", "an answer about the first file must not label the second")
  assert.equal(state.fileTypeProbe.path, "/home/someone/Downloads/second.png")
  assert.equal(state.fileTypeProbe.running, true, "the file that arrived during a probe must be probed after it")
  probeExits(state, 0, "image/png")
  assert.equal(state.receivedFileType, "image/png")
  assert.equal(state.fileTypeProbe.running, false, "an answer about the file on screen ends the probing")
}
{
  // A probe that fails only withholds the preview, and one that outlives the
  // result has nothing left to probe.
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent(received("a", "/home/someone/Downloads/photo.jpg"))
  state.handleEvent({event: "incoming_done", sessionId: "a"})
  probeExits(state, 1, "")
  assert.equal(state.receivedFileType, "")
  assert.equal(state.fileTypeProbe.running, false)
  state.handleEvent(received("b", "/home/someone/Downloads/other.jpg"))
  state.receivedFile = ""
  state.fileTypeProbe.running = true
  probeExits(state, 0, "image/jpeg")
  assert.equal(state.receivedFileType, "")
  assert.equal(state.fileTypeProbe.running, false)
}
// The preview shows what the probe identified. A type the shell draws is shown
// from the received file itself; a phone format it cannot decode is first
// converted to a PNG by a separate process, whose answer must belong to the
// file still on screen.
function previewExits(state, code, path) {
  state.previewMaker.running = false
  state.previewMade(code, path)
}
{
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent(received("a", "/home/someone/Downloads/photo.jpg"))
  state.handleEvent({event: "incoming_done", sessionId: "a"})
  assert.equal(state.receivedPreview, "", "nothing is shown before the probe answers")
  probeExits(state, 0, "image/jpeg")
  assert.equal(state.receivedPreview, "/home/someone/Downloads/photo.jpg")
  assert.equal(state.previewMaker.running, false, "a type the shell draws needs no conversion")
}
{
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent(received("a", "/home/someone/Downloads/IMG_0001.HEIC"))
  state.handleEvent({event: "incoming_done", sessionId: "a"})
  probeExits(state, 0, "image/heic")
  assert.equal(state.receivedPreview, "", "a HEIC photo is never handed to the shell's decoder")
  assert.equal(state.previewMaker.path, "/home/someone/Downloads/IMG_0001.HEIC")
  assert.equal(state.previewMaker.running, true)
  previewExits(state, 0, "/run/user/1000/omarchy-nearby/previews/preview-abc.png")
  assert.equal(state.receivedPreview, "/run/user/1000/omarchy-nearby/previews/preview-abc.png")
  assert.equal(state.receivedFileType, "image/heic", "Copy still treats it as a picture")
}
{
  // A conversion that fails only withholds the preview.
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent(received("a", "/home/someone/Downloads/broken.avif"))
  state.handleEvent({event: "incoming_done", sessionId: "a"})
  probeExits(state, 0, "image/avif")
  previewExits(state, 1, "")
  assert.equal(state.receivedPreview, "")
  assert.equal(state.previewMaker.running, false)
}
{
  // A conversion still running for an earlier file must not show it under
  // the next one, and the next one gets its own conversion afterwards.
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent(received("a", "/home/someone/Downloads/first.heic"))
  state.handleEvent({event: "incoming_done", sessionId: "a"})
  probeExits(state, 0, "image/heic")
  assert.equal(state.previewMaker.path, "/home/someone/Downloads/first.heic")
  state.viewState = "receiving"
  state.handleEvent(received("b", "/home/someone/Downloads/second.heic"))
  state.handleEvent({event: "incoming_done", sessionId: "b"})
  probeExits(state, 0, "image/heic")
  assert.equal(state.previewMaker.path, "/home/someone/Downloads/first.heic", "a busy converter is not restarted")
  previewExits(state, 0, "/run/user/1000/omarchy-nearby/previews/preview-first.png")
  assert.equal(state.receivedPreview, "", "the first file's preview must not appear under the second")
  assert.equal(state.previewMaker.path, "/home/someone/Downloads/second.heic")
  assert.equal(state.previewMaker.running, true)
  previewExits(state, 0, "/run/user/1000/omarchy-nearby/previews/preview-second.png")
  assert.equal(state.receivedPreview, "/run/user/1000/omarchy-nearby/previews/preview-second.png")

  // A late answer after the result was dismissed has nothing to attach to.
  state.receivedFile = ""
  state.receivedPreview = ""
  state.previewMaker.path = "/home/someone/Downloads/second.heic"
  previewExits(state, 0, "/run/user/1000/omarchy-nearby/previews/preview-late.png")
  assert.equal(state.receivedPreview, "")
  assert.equal(state.previewMaker.running, false)
}
assert.match(source, /command: \[root\.pluginDir \+ "\/bin\/nearby-preview-image", previewMaker\.path\]/,
  "the received path must reach the preview converter as one argument, never through a shell")

{
  // A receive that finishes behind a queued request never shows its result,
  // so there is nothing on screen to attach a preview to.
  const state = engine({viewState: "receiving", saveDirectory: "/home/someone/Downloads"})
  state.handleEvent(received("a", "/home/someone/Downloads/photo.jpg"))
  state.handleEvent(incoming("queued"))
  state.handleEvent({event: "incoming_done", sessionId: "a"})
  assert.equal(state.viewState, "incoming")
  assert.equal(state.receivedFile, "")
  assert.equal(state.fileTypeProbe.running, false)
}
{
  // A sender that delivers nothing still completes; the previous session's
  // path must not be offered as this one's file.
  const state = engine({viewState: "receiving", lastReceivedPath: "/home/someone/Downloads/old.jpg", receivedSession: "old", receivedFileCount: 1})
  state.handleEvent({event: "incoming_progress", sessionId: "empty", name: "x", sender: "Phone", bytes: 0, total: 0})
  state.handleEvent({event: "incoming_done", sessionId: "empty"})
  assert.equal(state.viewState, "success")
  assert.equal(state.receivedFile, "")
}
assert.match(source, /onViewStateChanged: if \(viewState !== "success"\) \{ receivedFile = ""; receivedFileType = ""; receivedPreview = ""; receivedShowPath = ""; receivedShowMode = "" \}/,
  "leaving the result must withdraw the file and its preview, so a later result cannot show them")
assert.match(source, /command: \["file", "--brief", "--mime-type", "--", fileTypeProbe\.path\]/,
  "the type must come from the bytes, with the path kept from being read as an option")
assert.match(source, /onExited: function\(code\) \{ root\.fileTypeProbed\(code, String\(fileTypeOutput\.text \|\| ""\)\.trim\(\)\) \}/,
  "the probe's answer must go through the check that it is still about the file on screen")

{
  const state = engine({viewState: "sending", outgoingTransferId: "tx-1", transferName: "first.txt"})
  state.handleEvent({event: "outgoing_progress", transferId: "tx-1", name: "second.txt", bytes: 10, total: 100})
  assert.equal(state.transferName, "second.txt")
  assert.equal(state.progress, 0.1)
  state.handleEvent({event: "outgoing_progress", transferId: "old", name: "stale.txt", bytes: 90, total: 100})
  assert.equal(state.transferName, "second.txt", "a late transfer must not change the active file name")
  assert.equal(state.progress, 0.1)
  state.handleEvent({event: "outgoing_progress", transferId: "tx-1", bytes: 20, total: 100})
  assert.equal(state.transferName, "second.txt", "progress without a name retains the active file")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "outgoing"})
  const transferId = state.outgoingTransferId
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "deferred"})
  state.handleEvent(incoming("files"))
  state.handleEvent({event: "outgoing_done", transferId})
  assert.equal(state.viewState, "incoming")
  state.declineIncoming()
  assert.equal(state.viewState, "text", "deferred text must follow the last queued file request")
  assert.equal(state.incomingText, "deferred")
}

// Received text on screen is the only copy there is: an offer that arrives
// before it was copied must hold it, not discard it.
{
  const state = engine()
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "code 4821"})
  state.handleEvent(incoming("files"))
  assert.equal(state.viewState, "incoming", "a new offer still takes the view")
  state.declineIncoming()
  assert.equal(state.viewState, "text", "declining the offer must return to the text it interrupted")
  assert.equal(state.incomingText, "code 4821")
}

{
  const state = engine()
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "code 4821"})
  state.handleEvent(incoming("r-2", "Bob"))
  state.acceptIncoming()
  state.handleEvent({event: "incoming_accepted", requestId: "r-2"})
  state.handleEvent({event: "incoming_progress", sessionId: "s-1", name: "photo.jpg", sender: "Bob", bytes: 1, total: 1})
  state.handleEvent({event: "incoming_done", sessionId: "s-1"})
  assert.equal(state.viewState, "text", "a finished receive must return to the text it interrupted")
  assert.equal(state.incomingText, "code 4821")
  state.noteTextCopied()
  assert.equal(state.transferPeer, "Alice", "the copied text is from its own sender, not the later one")
}

// Accepts the text request on screen, as its sender then delivers it.
function acceptText(state, requestId, sender, text) {
  state.acceptIncoming()
  state.handleEvent({event: "incoming_accepted", requestId})
  state.handleEvent({event: "incoming_text", sender, text})
}

// A second text must not overwrite one that has not been copied: it shows
// first, and the earlier one returns after it.
{
  const state = engine()
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "one"})
  state.handleEvent(incoming("r-2", "Carol"))
  acceptText(state, "r-2", "Carol", "two")
  assert.equal(state.viewState, "text")
  assert.equal(state.incomingText, "two", "the text just accepted is shown")
  state.noteTextCopied()
  assert.equal(state.transferPeer, "Carol")
  state.finishTerminal()
  assert.equal(state.viewState, "text", "the earlier text returns once the newer one is copied")
  assert.equal(state.incomingText, "one")
  state.noteTextCopied()
  assert.equal(state.transferPeer, "Alice")
  state.finishTerminal()
  assert.equal(state.viewState, "nearby")
}

// Dismissing without copying returns to the earlier text too.
{
  const state = engine()
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "one"})
  state.handleEvent(incoming("r-2", "Carol"))
  acceptText(state, "r-2", "Carol", "two")
  state.finishText()
  assert.equal(state.viewState, "text")
  assert.equal(state.incomingText, "one")
  state.finishText()
  assert.equal(state.viewState, "nearby")
  assert.equal(state.incomingText, "")
}

// A request that arrived while a text was being delivered must not be left
// queued behind it with nothing on screen to answer it.
{
  const state = engine()
  state.handleEvent(incoming("r-1", "Alice"))
  state.acceptIncoming()
  state.handleEvent({event: "incoming_accepted", requestId: "r-1"})
  state.handleEvent(incoming("r-2", "Bob"))
  state.notified.length = 0
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "hello"})
  assert.equal(state.viewState, "incoming", "the waiting request takes the view")
  assert.equal(state.incoming.requestId, "r-2")
  assert.deepEqual(notificationTitles(state), [strings.t("status.textReceived")], "a text held behind a request is announced")
  state.declineIncoming()
  assert.equal(state.viewState, "text", "the held text is shown once the request is answered")
  assert.equal(state.incomingText, "hello")
}

// A failed copy must not cost the text: it returns for another try.
{
  const state = engine()
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "one"})
  state.failTextCopy("no clipboard")
  assert.equal(state.viewState, "error")
  assert.equal(state.errorText, "no clipboard")
  state.finishTerminal()
  assert.equal(state.viewState, "text", "the text returns once the failure is dismissed")
  assert.equal(state.incomingText, "one")
  assert.equal(state.incomingTextSender, "Alice")
}

// A held text survives the helper stopping: it was already received.
{
  const state = engine()
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "one"})
  state.handleEvent(incoming("r-2", "Bob"))
  state.handleBackendExit(1)
  assert.equal(state.viewState, "error")
  state.finishTerminal()
  assert.equal(state.viewState, "text", "the held text returns once the failure is dismissed")
  assert.equal(state.incomingText, "one")
}

// Nor may a text take the view from a receive in progress, whose next
// progress event would retake it and leave the text unreachable.
{
  const state = engine()
  state.handleEvent(incoming("r-1", "Bob"))
  state.acceptIncoming()
  state.handleEvent({event: "incoming_accepted", requestId: "r-1"})
  state.handleEvent({event: "incoming_progress", sessionId: "s-1", name: "photo.jpg", sender: "Bob", bytes: 1, total: 2})
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "hello"})
  assert.equal(state.viewState, "receiving")
  assert.equal(state.transferPeer, "Bob", "a held text must not rename the transfer on screen")
  state.handleEvent({event: "incoming_done", sessionId: "s-1"})
  assert.equal(state.viewState, "text", "the held text is shown when the receive ends")
  assert.equal(state.incomingText, "hello")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "first"})
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "duplicate"})
  assert.equal(state.sent.filter(command => command.command === "send_text").length, 1,
    "a second begin before helper confirmation must not replace the active outgoing")
  assert.equal(state.pendingOutgoing.text, "first")
}

{
  const state = engine({backend: {running: false, write: () => { throw new Error("must not write") }}})
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "offline"})
  assert.equal(state.pendingOutgoing, null, "backend downtime must not create a pending outgoing phantom")
  assert.equal(state.outgoingTransferId, "")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "first"})
  const first = state.sent.at(-1)
  state.handleEvent({event: "outgoing_done", transferId: first.transfer_id})
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "second"})
  const second = state.sent.at(-1)
  assert.notEqual(first.transfer_id, second.transfer_id)
  assert.equal(first.text, "first")
  assert.equal(second.text, "second")
}

{
  const state = engine()
  state.handleEvent(incoming("a"))
  state.handleEvent(incoming("b"))
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "pending"})
  state.handleEvent({event: "outgoing_pin_required", transferId: state.outgoingTransferId})
  state.activeIncomingSession = "session-a"
  state.finishReceiverShutdown()
  assert.equal(state.incomingQueue.length, 0)
  assert.equal(state.incoming, null)
  assert.equal(state.activeIncomingSession, "")
  assert.equal(state.pendingOutgoing, null)
  assert.equal(state.outgoingTransferId, "")
  assert.equal(state.viewState, "nearby")
}

{
  const state = engine()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "pending"})
  state.handleEvent({event: "outgoing_pin_required", transferId: state.outgoingTransferId})
  state.handleBackendExit(1)
  assert.equal(state.pendingOutgoing, null)
  assert.equal(state.outgoingTransferId, "")
  assert.equal(state.viewState, "error")
  assert.match(state.errorText, /stopped|unavailable/i)
}

{
  const state = engine()
  state.handleEvent(incoming("a"))
  state.handleBackendExit(1)
  assert.equal(state.incoming, null)
  assert.equal(state.activeIncomingSession, "")
  assert.equal(state.viewState, "error", "helper exit must not leave an empty incoming view")
}

{
  const state = engine({viewState: "incoming_pin_edit"})
  state.handleBackendExit(1)
  assert.equal(state.viewState, "error",
    "helper exit must not leave receiver security controls connected to nothing")
  assert.match(state.errorText, /receiver security/i)
}

{
  // A helper that exits before announcing itself still uses the bounded retry
  // schedule. Its cause is independent: an early exit is not, by itself,
  // evidence that the LocalSend port is occupied.
  const restarts = []
  const state = engine({
    backendAcceptedThisRun: false,
    backendRestart: {attempts: 0, interval: 0, restart() { restarts.push(this.attempts) }, stop: () => {}},
  })
  state.handleBackendExit(1)
  assert.equal(state.backendRestart.attempts, 1,
    "a helper that never became ready must still be retried")
  assert.deepEqual(restarts, [1])
  assert.doesNotMatch(state.errorText, /installer|build\.sh/,
    "a helper that ran and exited is not fixed by reinstalling the plugin")
}

{
  const state = engine({
    backendAcceptedThisRun: false,
    backendRestart: {attempts: 4, interval: 0, restart: () => { throw new Error("must not retry") }, stop: () => {}},
  })
  state.handleBackendExit(1)
  assert.match(state.errorText, /could not start/i)
  assert.doesNotMatch(state.errorText, /53317|LocalSend/i,
    "an unknown pre-ready failure must remain generic")
}

{
  const restarts = []
  const state = engine({
    backendAcceptedThisRun: false,
    backendRestart: {attempts: 0, interval: 0, restart() { restarts.push(this.attempts) }, stop: () => {}},
  })
  state.handleEvent({event: "startup_failed", code: "receiver_port_in_use", port: 53317})
  assert.equal(state.backendStartupFailureCode, "receiver_port_in_use")
  assert.equal(state.backendStartupFailurePort, 53317)
  state.handleBackendExit(1)
  assert.equal(state.backendRestart.attempts, 1,
    "a confirmed port conflict must preserve bounded retries")
  assert.deepEqual(restarts, [1])
}

{
  const state = engine({
    backendAcceptedThisRun: false,
    backendRestart: {attempts: 4, interval: 0, restart: () => { throw new Error("must not retry") }, stop: () => {}},
  })
  state.handleEvent({event: "startup_failed", code: "receiver_port_in_use", port: 53317})
  state.handleBackendExit(1)
  assert.match(state.errorText, /53317/,
    "a confirmed port conflict that outlasts retries must name the port")
  assert.match(state.errorText, /another LocalSend receiver/i)
  assert.match(state.errorText, /quit it|close it/i,
    "the final message must tell the user how to release the port")
}

{
  const restarts = []
  const state = engine({
    backendAcceptedThisRun: false,
    backendRestart: {attempts: 0, interval: 0, restart() { restarts.push(true) }, stop: () => {}},
  })
  state.handleEvent({event: "startup_failed", code: "receiver_security_settings_invalid"})
  state.handleBackendExit(1)
  assert.match(state.errorText, /security settings are invalid/i)
  assert.match(state.errorText, /settings\.json/)
  assert.match(state.errorText, /XDG state directory/i)
  assert.match(state.errorText, /preserving your incoming PIN/i)
  assert.doesNotMatch(state.errorText, /remove|delete/i)
  assert.deepEqual(restarts, [],
    "a persistent security configuration error must fail closed without a retry loop")
}

{
  const state = engine()
  state.handleEvent({event: "incoming_text", sender: "Alice", text: "clipboard"})
  assert.equal(state.viewState, "text")
  state.finishText()
  assert.equal(state.viewState, "nearby", "received text must have an exit independent of wl-copy completion")
  assert.equal(state.incomingText, "")
}

{
  const state = engine({viewState: "text", incomingText: "copied"})
  state.noteTextCopied()
  assert.equal(state.viewState, "success")
  assert.equal(state.statusText, "Received")
  const late = engine({viewState: "nearby"})
  late.noteTextCopied()
  assert.equal(late.viewState, "nearby",
    "late wl-copy completion must not reopen a text result after the user exits")
}

{
  const state = engine({viewState: "success", discoveryActive: false})
  state.finishTerminal()
  assert.equal(state.viewState, "nearby")
  assert.equal(state.discoveryActive, true, "Done must restart discovery")
  assert.equal(state.sent.at(-1).command, "discovery_start")
}

{
  // The startup window itself: the service exists before shell.json has been
  // applied, so eligibility to run has to be false then, not merely corrected
  // afterwards. Evaluating the binding is the only way to cover the window --
  // checking receiverEnabled after the fact would pass even if the helper had
  // already bound the port.
  assert.equal(backendEligible({receiverConfigured: false, receiverEnabled: true, pluginVersion: "1.0.6-dev"}), false,
    "the helper must not be eligible to start before shell.json has been read")
  assert.equal(backendEligible({receiverConfigured: true, receiverEnabled: false, pluginVersion: "1.0.6-dev"}), false,
    "a persisted receiverEnabled: false must keep the helper stopped")
  assert.equal(backendEligible({receiverConfigured: true, receiverEnabled: true, pluginVersion: ""}), false,
    "the helper must not start before its version is known")
  assert.equal(backendEligible({receiverConfigured: true, receiverEnabled: true, pluginVersion: "1.0.6-dev"}), true)
}

{
  // Replaying the real startup order: the config arrives after the service is
  // built, and a persisted off must never pass through an eligible state.
  const off = {version: 1, bar: {layout: {right: [{id: "oma.nearby", receiverEnabled: false}]}}, plugins: []}
  const observed = []
  for (const config of [null, {version: 1, bar: {layout: {right: []}}, plugins: []}, off]) {
    const entry = Model.barEntry(config, "oma.nearby")
    observed.push(backendEligible({
      receiverConfigured: entry !== null,
      receiverEnabled: Model.receiverEnabledIn(entry),
      pluginVersion: "1.0.6-dev",
    }))
  }
  assert.deepEqual(observed, [false, false, false],
    "a persisted off receiver must not become eligible at any point during startup")
}

{
  // The persisted value and the effective value are one value, so they cannot
  // diverge: there is nothing to synchronize and no snapshot to go stale.
  const config = {version: 1, bar: {layout: {right: [{id: "oma.nearby", receiverEnabled: false}]}}, plugins: []}
  const state = engine({shell: {shellConfig: config, updateEntryInline: () => true}})
  const entry = Model.barEntry(config, "oma.nearby")
  assert.equal(Model.receiverEnabledIn(entry), false)
  assert.deepEqual(entry.settings, {receiverEnabled: false})
  assert.equal(entry.id, "oma.nearby")
  // Turning the receiver on writes the entry rather than a second copy of the
  // state, so a later read of the config is what makes it effective.
  const writes = []
  // Objects built inside the vm realm carry that realm's prototype, so they
  // are compared by value.
  state.shell = {shellConfig: config, updateEntryInline: (id, settings) => { writes.push([id, JSON.parse(JSON.stringify(settings))]); return true }}
  state.persistReceiverEnabled(true)
  assert.deepEqual(writes, [["oma.nearby", {receiverEnabled: true}]],
    "toggling must persist the entry, which is the only place the state lives")
}

{
  // Other keys on the entry survive a receiver toggle.
  const config = {version: 1, bar: {layout: {right: [{id: "oma.nearby", tooltip: "keep me"}]}}, plugins: []}
  const entry = Model.barEntry(config, "oma.nearby")
  const writes = []
  const state = engine({
    pluginSettings: entry.settings,
    moduleEntryId: entry.id,
    shell: {shellConfig: config, updateEntryInline: (id, settings) => { writes.push(JSON.parse(JSON.stringify(settings))); return true }},
  })
  state.persistReceiverEnabled(false)
  assert.deepEqual(writes, [{tooltip: "keep me", receiverEnabled: false}],
    "persisting the receiver must not drop unrelated inline settings")
}

// The folder for received files is one more setting of the entry. Choosing it
// writes the entry and nothing else: the restart follows from the config
// changing, so a hand-edited shell.json takes the same path as the panel.
{
  const config = {version: 1, bar: {layout: {right: [{id: "oma.nearby", receiverEnabled: true}]}}, plugins: []}
  const entry = Model.barEntry(config, "oma.nearby")
  const writes = []
  const state = engine({
    pluginSettings: entry.settings,
    moduleEntryId: entry.id,
    shell: {shellConfig: config, updateEntryInline: (id, settings) => { writes.push(JSON.parse(JSON.stringify(settings))); return true }},
  })
  state.setDownloadDir("/home/someone/Pictures/Phone")
  assert.deepEqual(writes, [{receiverEnabled: true, downloadDir: "/home/someone/Pictures/Phone"}],
    "the chosen folder must be persisted beside the settings already on the entry")
  assert.equal(state.sent.length, 0, "choosing a folder must not stop the helper before the config has changed")
  state.setDownloadDir("relative/path")
  state.setDownloadDir("")
  assert.equal(writes.length, 1, "only an absolute path is a folder the helper would use")
  state.downloadDir = "/home/someone/Pictures/Phone"
  state.setDownloadDir("/home/someone/Pictures/Phone")
  assert.equal(writes.length, 1, "choosing the folder already in use must not rewrite the config")
}
assert.match(source, /readonly property string downloadDir: Model\.downloadDirIn\(pluginSettings\)\n\s*onDownloadDirChanged: restartBackend\(\)/,
  "a changed folder must restart the helper, which reads its download directory once")
assert.match(source, /environment: root\.downloadDir !== "" \? \(\{ XDG_DOWNLOAD_DIR: root\.downloadDir \}\) : \(\{\}\)/,
  "the chosen folder reaches the helper as XDG_DOWNLOAD_DIR, and no choice leaves its XDG lookup alone")
{
  // Applying a new folder is a helper restart through the bounded restart
  // that already covers a helper stopping on its own.
  let restarts = 0
  const state = engine({viewState: "nearby", backendRestart: {attempts: 0, interval: 0, restart: () => { restarts++ }, stop: () => {}}})
  state.root = state
  state.restartBackend()
  assert.deepEqual(state.sent, [{command: "shutdown"}])
  assert.equal(state.restartPending, true)
  state.backend.running = false
  state.handleBackendExit(0)
  assert.equal(restarts, 1, "the helper must come back after applying the folder")
  assert.equal(state.restartPending, false)
  assert.equal(state.statusText, "Restarting…", "a restart the user asked for must not read as a failure")
  assert.equal(state.viewState, "nearby")
  // The next exit is an ordinary one again.
  state.handleBackendExit(0)
  assert.equal(state.statusText, "Receiver stopped")
}
{
  // A receiver that gave up on a folder it could not create has no helper to
  // stop. A changed folder gives it its attempts back and starts it.
  let restarts = 0
  const stopped = () => ({
    backendReady: false, statusText: "Could not start", errorText: "Nearby receiver could not start.",
    backend: {running: false, write: () => { throw new Error("no helper to write to") }},
    backendRestart: {attempts: 4, interval: 8000, restart: () => { restarts++ }, stop: () => {}},
  })
  const state = engine(stopped())
  state.restartBackend()
  assert.equal(restarts, 1, "a receiver that gave up must start again once the folder changes")
  assert.equal(state.backendRestart.attempts, 0)
  assert.equal(state.backendRestart.interval, 0)
  assert.equal(state.restartPending, false)
  assert.equal(state.statusText, "Starting receiver…")
  assert.equal(state.errorText, "", "the failure of the previous folder must not stay on screen")
  for (const reason of [{receiverEnabled: false}, {backendVersionMismatch: true}, {helperMissing: true}]) {
    const held = engine({...stopped(), ...reason})
    held.restartBackend()
    assert.equal(restarts, 1, `${Object.keys(reason)[0]} keeps the receiver stopped whatever the folder is`)
    assert.equal(held.statusText, "Could not start")
  }
  const stopping = engine({shutdownPending: true})
  stopping.restartBackend()
  assert.equal(stopping.sent.length, 0, "a receiver being turned off must not be restarted")
  assert.equal(stopping.restartPending, false)
}
{
  // Turning the receiver off while a restart is pending must win.
  const state = engine({viewState: "nearby", shell: {updateEntryInline: () => true}})
  state.root = state
  state.restartBackend()
  state.toggleReceiver()
  state.backend.running = false
  state.handleBackendExit(0)
  assert.equal(state.statusText, "Turned off")
  assert.equal(state.restartPending, false)
}
{
  const state = engine({backendReady: false, backendAcceptedThisRun: false})
  state.handleEvent({event: "ready", helperVersion: "1.0.4", directory: "/home/someone/Pictures/Phone"})
  assert.equal(state.saveDirectory, "/home/someone/Pictures/Phone",
    "the panel shows the directory the helper resolved, not the one it was asked for")
}
{
  // The helper does not say why it stopped before it was ready. With a chosen
  // folder the message has to name it and the way back, because the row that
  // changes it is hidden while the receiver is down.
  const state = engine({
    downloadDir: "/run/media/someone/Stick/in", backendAcceptedThisRun: false,
    backendRestart: {attempts: 4, interval: 0, restart: () => {}, stop: () => {}},
    backend: {running: false, write: () => {}},
  })
  state.root = state
  state.handleBackendExit(1)
  assert.equal(state.statusText, "Could not start")
  assert.match(state.errorText, /\/run\/media\/someone\/Stick\/in/)
  assert.match(state.errorText, /Use Downloads/)
}
{
  // Going back to Downloads removes the setting. Writing ~/Downloads instead
  // would pin that folder and stop following user-dirs.dirs.
  const config = {version: 1, bar: {layout: {right: [{id: "oma.nearby", receiverEnabled: true, downloadDir: "/data/in"}]}}, plugins: []}
  const entry = Model.barEntry(config, "oma.nearby")
  const writes = []
  const state = engine({
    pluginSettings: entry.settings, downloadDir: "/data/in", moduleEntryId: entry.id,
    shell: {shellConfig: config, updateEntryInline: (id, settings) => { writes.push(settings); return true }},
  })
  state.useDownloads()
  assert.equal(writes.length, 1)
  assert.deepEqual(Object.keys(writes[0]), ["receiverEnabled"],
    "the entry must lose downloadDir and keep its other settings")
  state.downloadDir = ""
  state.useDownloads()
  assert.equal(writes.length, 1, "with no folder chosen there is nothing to remove")
}
{
  // The home folder and the folders above it are refused, with the reason.
  const writes = []
  const state = engine({viewState: "nearby", shell: {updateEntryInline: (id, settings) => { writes.push(settings); return true }}})
  for (const path of ["/home/someone", "/home/someone/", "/home", "/", "/home/someone/Pictures/.."]) {
    state.viewState = "nearby"
    state.errorText = ""
    state.setDownloadDir(path)
    assert.equal(state.viewState, "error", `${path} must be refused where the user can read why`)
    assert.equal(state.statusText, "Folder not used")
    assert.match(state.errorText, /home folder/)
  }
  state.viewState = "incoming"
  state.errorText = ""
  state.setDownloadDir("/home/someone")
  assert.equal(state.viewState, "incoming", "the refusal must not replace a request that arrived while the chooser was open")
  assert.equal(writes.length, 0, "a refused folder must not be persisted")
  state.viewState = "nearby"
  state.setDownloadDir("/home/someone/Pictures")
  assert.equal(writes.length, 1, "a folder inside the home folder is an ordinary choice")
  assert.equal(state.viewState, "nearby")
}

{
  // Quattro accepts string-form entries in bar.layout, but its existing
  // updateEntryInline() only matches objects through entry.id. Persisting from
  // a string must therefore promote that exact slot to object form rather than
  // silently leaving the authoritative receiver state on.
  const config = {
    version: 1,
    bar: {layout: {right: ["other.before", "oma.nearby", {id: "other.after", x: 1}]}},
    plugins: [],
  }
  const shell = {
    shellConfig: config,
    updateEntryInline(id, settings) {
      const entries = this.shellConfig.bar.layout.right
      const index = entries.findIndex(entry => entry && entry.id === id)
      if (index < 0) return false
      entries[index] = {id, ...settings}
      return true
    },
    mutateShellConfig(mutator) {
      const copy = JSON.parse(JSON.stringify(this.shellConfig))
      mutator(copy)
      this.shellConfig = copy
    },
  }
  const state = engine({
    shell,
    moduleEntryId: "oma.nearby",
    manifestPluginId: "oma.nearby",
    pluginSettings: {},
  })

  state.persistReceiverEnabled(false)
  assert.deepEqual(shell.shellConfig.bar.layout.right,
    ["other.before", {id: "oma.nearby", receiverEnabled: false}, {id: "other.after", x: 1}],
    "persisting off must promote the matching string in place without changing its neighbors")
  const offEntry = Model.barEntry(shell.shellConfig, "oma.nearby")
  assert.equal(Model.receiverEnabledIn(offEntry), false)
  assert.equal(backendEligible({receiverConfigured: true, receiverEnabled: false, pluginVersion: "1.0.6-dev"}), false)

  state.pluginSettings = offEntry.settings
  state.persistReceiverEnabled(true)
  const onEntry = Model.barEntry(shell.shellConfig, "oma.nearby")
  assert.equal(Model.receiverEnabledIn(onEntry), true)
  assert.equal(backendEligible({receiverConfigured: true, receiverEnabled: true, pluginVersion: "1.0.6-dev"}), true)
  assert.equal(shell.shellConfig.bar.layout.right.filter(entry =>
    entry === "oma.nearby" || (entry && entry.id === "oma.nearby")).length, 1,
    "promoting and toggling a string-form entry must not create a duplicate")
}

{
  // A scoped host's updateEntryInline() skips a bare id and returns false, and
  // the receiver writes "off" only after the helper stops. Refuse before
  // stopping it, or the helper goes down with the entry still saying on.
  let writes = 0
  const shell = {updateEntryInline() { writes++; return false }, mutateShellConfig() { throw new Error("denied") }}
  const state = engine({
    shell,
    fileShellConfig: {version: 1, bar: {layout: {right: ["oma.nearby"]}}, plugins: []},
    moduleEntryId: "oma.nearby",
    manifestPluginId: "oma.nearby",
    pluginSettings: {},
    receiverEnabled: true,
    viewState: "nearby",
  })

  state.toggleReceiver()
  assert.equal(state.shutdownPending, false, "the helper must keep running when the off state cannot be saved")
  assert.equal(state.sent.length, 0)
  assert.equal(writes, 0)
  assert.equal(state.viewState, "error")
  assert.match(state.errorText, /\{"id":"oma\.nearby"\}/, "the error must give the exact entry to write")

  state.viewState = "nearby"
  state.setDownloadDir("/mnt/incoming")
  assert.equal(state.viewState, "error", "a chosen folder must not vanish without a word")
  assert.equal(writes, 0)

  state.viewState = "receiving"
  state.errorText = ""
  state.toggleReceiver()
  assert.equal(state.viewState, "receiving", "the notice must not replace a transfer's view")
}

// Omarchy 4.0.3+ injects a scoped PluginShellApi that no longer carries
// shellConfig. The fallback file is what the receiver reads, and a valid one
// must not permanently resolve the toggle to off.
{
  const state = engine({
    fileShellConfig: {version: 1, bar: {layout: {right: [{id: "oma.nearby"}]}}, plugins: []},
    shell: {},
  })
  assert.equal(Object.hasOwn(state.shell, "shellConfig"), false,
    "the scoped shell test fixture must model the missing shellConfig")
  assert.equal(Model.receiverEnabledIn(configEntry(state)), true,
    "a valid fallback entry without a receiver setting means on, like the injected config")
}
{
  const state = engine({
    fileShellConfig: {version: 1, bar: {layout: {right: [{id: "oma.nearby", receiverEnabled: false}]}}, plugins: []},
    shell: {},
  })
  assert.equal(Model.receiverEnabledIn(configEntry(state)), false,
    "the fallback file must keep a persisted off the source the toggle reads")
}

// A legacy host that still injects the real shell.shellConfig keeps using it:
// the file must never override the live injected config.
{
  const legacy = {version: 1, bar: {layout: {right: [{id: "oma.nearby", receiverEnabled: true}]}}, plugins: []}
  const fileOff = {version: 1, bar: {layout: {right: [{id: "oma.nearby", receiverEnabled: false}]}}, plugins: []}
  const state = engine({shell: {shellConfig: legacy}, fileShellConfig: fileOff})
  assert.equal(state.hasLegacyShellConfig, true)
  assert.equal(Model.receiverEnabledIn(configEntry(state)), true,
    "a real injected shellConfig stays authoritative on legacy hosts")
}

// Config reload: the watched file is what a modern shell update flips, and a
// restart reads the file again, so the persisted value must become effective.
{
  const state = engine({fileShellConfig: {version: 1, bar: {layout: {right: []}}, plugins: []}, shell: {}})
  assert.equal(configEntry(state), null, "a file that does not contain the entry keeps the receiver off")
  state.fileShellConfig = {version: 1, bar: {layout: {right: [{id: "oma.nearby", receiverEnabled: true}]}}, plugins: []}
  assert.equal(Model.receiverEnabledIn(configEntry(state)), true,
    "a refreshed fallback must make the persisted receiver state effective")
}

// OFF -> ON on a scoped shell must persist through the self-scoped
// updateEntryInline(), and a mutateShellConfig() that only exists as a denied
// capability must never be called or swallow the write.
{
  const config = {version: 1, bar: {layout: {right: [{id: "oma.nearby", receiverEnabled: false}]}}, plugins: []}
  const writes = []
  const mutates = []
  const state = engine({
    fileShellConfig: config,
    moduleEntryId: "oma.nearby",
    manifestPluginId: "oma.nearby",
    pluginSettings: {receiverEnabled: false},
    shell: {
      updateEntryInline(id, settings) { writes.push([id, JSON.parse(JSON.stringify(settings))]); return true },
      mutateShellConfig() { mutates.push(true); return false },
    },
  })
  state.persistReceiverEnabled(true)
  assert.deepEqual(writes, [["oma.nearby", {receiverEnabled: true}]],
    "a scoped shell must persist through the self-scoped updateEntryInline()")
  assert.deepEqual(mutates, [],
    "a denied mutateShellConfig() must never capture the toggle and drop the write")
  assert.equal(backendEligible({receiverConfigured: true, receiverEnabled: true, pluginVersion: "1.0.6-dev"}), true,
    "the persisted ON must leave the helper eligible to start")
}

// ON -> OFF on a scoped shell preserves the entry's unrelated settings.
{
  const config = {version: 1, bar: {layout: {right: [{id: "oma.nearby", tooltip: "keep me", receiverEnabled: true}]}}, plugins: []}
  const writes = []
  const state = engine({
    fileShellConfig: config,
    moduleEntryId: "oma.nearby",
    manifestPluginId: "oma.nearby",
    pluginSettings: {tooltip: "keep me", receiverEnabled: true},
    shell: {updateEntryInline(id, settings) { writes.push(JSON.parse(JSON.stringify(settings))); return true }},
  })
  state.persistReceiverEnabled(false)
  assert.deepEqual(writes, [{tooltip: "keep me", receiverEnabled: false}],
    "an OFF write on a scoped shell must preserve unrelated inline settings")
  assert.equal(backendEligible({receiverConfigured: true, receiverEnabled: false, pluginVersion: "1.0.6-dev"}), false)
}

// No unguarded shell.shellConfig read may remain in the service: the only
// allowed reads sit behind hasLegacyShellConfig as the legacy compatibility
// path.
assert.doesNotMatch(source, /Model\.barEntry\(shell\.shellConfig/,
  "configEntry must derive from the compatibility source, not shell.shellConfig")
assert.doesNotMatch(source, /Model\.hasStringBarEntry\(shell\.shellConfig/,
  "string promotion must be decided from the compatibility source")
assert.match(source, /readonly property bool hasLegacyShellConfig:\s*!!shell && !!shell\.shellConfig/,
  "the legacy-host discriminator must require a truthy shell.shellConfig")
assert.match(source, /readonly property var effectiveShellConfig:\s*hasLegacyShellConfig \? shell\.shellConfig : fileShellConfig/,
  "the compatibility source must prefer the live injected config when present")
assert.match(source, /watchChanges:\s*true/,
  "the fallback shell.json watcher must track the shell's atomic rewrites")
assert.match(source, /onFileChanged:\s*reload\(\)/,
  "the watcher must refresh after the shell persists a settings update")

// The Rust registry caps its peers, and the device list is that registry's
// frontend mirror: both individual `device` events and `peer_snapshot` results
// must go through the same Model bound so a closed discovery view cannot keep
// a growing array.
{
  const state = engine()
  for (let i = 0; i < Model.MAX_DEVICES + 100; i++) state.handleEvent({event: "device", device: {fingerprint: "fp-"+i, alias: "Device-"+String(i).padStart(4, "0")}})
  assert.equal(state.devices.length, Model.MAX_DEVICES)
  const many = []
  for (let i = 0; i < Model.MAX_DEVICES + 50; i++) many.push({fingerprint: "snap-"+i, alias: "Snap-"+String(i).padStart(4, "0")})
  state.handleEvent({event: "peer_snapshot", devices: many})
  assert.ok(state.devices.length <= Model.MAX_DEVICES)
}

assert.match(source,
  /function failWith\(message\)\s*\{\s*viewState="error";\s*errorText=message;\s*statusText=errorText\s*\}/,
  "failWith must keep statusText aligned with errorText for every failure that reaches it")



// A directory chooser can finish after an incoming request or outgoing transfer
// takes the shared service. Neither monitor may restart that active helper.
for (const busy of [
  {viewState: "receiving"}, {viewState: "sending"}, {viewState: "pin"},
  {viewState: "incoming"}, {pendingOutgoing: {kind: "files"}},
  {activeIncomingSession: "session"}, {incomingPinUpdating: true}, {incomingQueue: [{requestId: "waiting"}]},
]) {
  const writes = []
  const state = engine({...busy, downloadDir: "/data/current",
    shell: {updateEntryInline: (id, settings) => { writes.push(settings); return true }}})
  const originalView = state.viewState
  state.setDownloadDir("/data/new")
  state.useDownloads()
  assert.equal(writes.length, 0, "a late folder action must not persist settings during an active operation")
  assert.equal(state.sent.length, 0, "a late folder action must not shut down the active helper")
  assert.equal(state.viewState, originalView)
}


// Direction is state, independent of the translated success message.
{
  const state = engine({viewState:'sending'})
  state.finishOutgoing('success','Enviado',true)
  assert.equal(state.transferWasOutgoing,true)
  state.finishIncoming('success','Recibido',true)
  assert.equal(state.transferWasOutgoing,false)
  state.transferWasOutgoing=true
  state.viewState='text'
  state.noteTextCopied()
  assert.equal(state.transferWasOutgoing,false)
}
// Translate the whole notification sentence without expanding remote %N or
// letting peer aliases/filenames introduce notification markup.
{
  const spanish = require('../i18n/es-MX.json')
  const translated = {...strings, t(key,args) {
    const text = spanish[key]
    assert.equal(typeof text,'string')
    return text.replace(/%(\d+)/g,(match,n) => args && args[Number(n)-1] !== undefined ? String(args[Number(n)-1]) : match)
  }}
  const state = engine({anyViewOpen:false,strings:translated})
  state.handleEvent({event:'incoming_request',requestId:'translated',sender:'<b>%2</b>',files:[{name:'<file>&%1'}]})
  assert.equal(state.notified[0].at(-2),'Transferencia entrante')
  assert.equal(state.notified[0].at(-1),'De &lt;b&gt;%2&lt;/b&gt;: &lt;file&gt;&amp;%1')
}

// IPC status values belong to the protocol, regardless of display language.
{
  const state = engine({strings:{...strings,t:() => 'desconocido'}})
  assert.equal(state.summonView('summon'),'unknown')
  state.shell={summon:() => false}
  assert.equal(state.summonView('summon'),'unknown')
  state.shell={summon:() => true}
  assert.equal(state.summonView('summon'),'ok')
}

// Speed and time left follow the visible transfer's own progress events, and
// start from nothing for each new transfer.
{
  const MiB = 1024 * 1024
  const clock = {now: 0}
  const state = engine({viewState: "sending", outgoingTransferId: "tx-1", Date: {now: () => clock.now}})
  state.handleEvent({event: "outgoing_preparing", transferId: "tx-1", name: "big.iso", target: "Phone"})
  for (const [time, bytes] of [[0, 0], [1000, 10 * MiB], [2000, 20 * MiB]]) {
    clock.now = time
    state.handleEvent({event: "outgoing_progress", transferId: "tx-1", bytes, total: 140 * MiB})
  }
  assert.equal(state.progressDetail, "10 MB/s · 15 s left")
  clock.now = 2500
  state.handleEvent({event: "outgoing_progress", transferId: "old", bytes: 139 * MiB, total: 140 * MiB})
  assert.equal(state.progressDetail, "10 MB/s · 15 s left", "a late transfer's progress must not change the speed")
  state.handleEvent({event: "outgoing_done", transferId: "tx-1"})
  assert.equal(state.progressDetail, "", "a finished transfer shows no speed")
  assert.equal(state.rateSamples.length, 0)

  // A receive accepted next starts from nothing, not from the send's samples.
  state.handleEvent(incoming("next"))
  state.acceptIncoming()
  assert.equal(state.progressDetail, "")
  for (const [time, bytes] of [[10000, 0], [12000, 4 * MiB]]) {
    clock.now = time
    state.handleEvent({event: "incoming_progress", sessionId: "rx", name: "a.bin", sender: "Phone", bytes, total: 8 * MiB})
  }
  assert.equal(state.progressDetail, "2.0 MB/s · a few seconds left")
  state.handleEvent({event: "incoming_done", sessionId: "rx"})
  assert.equal(state.progressDetail, "")
}
{
  // A receive finishing in the background while a send is on screen must not
  // clear the send's speed.
  const MiB = 1024 * 1024
  const clock = {now: 0}
  const state = engine({viewState: "sending", outgoingTransferId: "tx-1", Date: {now: () => clock.now},
    pendingOutgoing: {kind: "files", device: {fingerprint: "phone"}, paths: ["/a"]}, activeIncomingSession: "rx"})
  for (const [time, bytes] of [[0, 0], [2000, 20 * MiB]]) {
    clock.now = time
    state.handleEvent({event: "outgoing_progress", transferId: "tx-1", bytes, total: 140 * MiB})
  }
  state.handleEvent({event: "incoming_progress", sessionId: "rx", name: "a", sender: "Phone", bytes: 1, total: 2})
  state.handleEvent({event: "incoming_done", sessionId: "rx"})
  assert.equal(state.progressDetail, "10 MB/s · 15 s left")
}

// A text request's notification names it a message and never carries its
// content, which would otherwise stay in the notification history.
{
  const state = engine({viewState: "nearby", anyViewOpen: false})
  state.handleEvent({event: "incoming_request", requestId: "msg", sender: "Alice",
    files: [{id: "1", name: "3f2a9c.txt", size: 18, type: "text/plain", preview: "my secret password"}], total: 18})
  assert.deepEqual(notificationCommands(state), [[
    "omarchy-notification-send", "--app-name", "Nearby", "--urgency", "normal",
    "Incoming transfer", "From Alice: Message",
  ]])
  assert.doesNotMatch(JSON.stringify(Array.from(state.notified[0])), /secret/)
}

// Failures shown in the panel use the helper's code, translated, and fall back
// to its message when there is no code.
{
  const state = engine({viewState: "sending", outgoingTransferId: "tx-1",
    pendingOutgoing: {kind: "files", device: {fingerprint: "phone"}, paths: ["/a"]}})
  state.handleEvent({event: "outgoing_failed", transferId: "tx-1", code: "declined", message: "Transfer declined"})
  assert.equal(state.errorText, "The transfer was declined")
}
{
  const state = engine({viewState: "receiving", activeIncomingSession: "rx"})
  state.handleEvent({event: "incoming_failed", sessionId: "rx", code: "disk_full", message: "No space left on device (os error 28)"})
  assert.equal(state.errorText, "There is not enough space to save the files")
}
{
  const state = engine({viewState: "receiving", activeIncomingSession: "rx"})
  state.handleEvent({event: "incoming_failed", sessionId: "rx", message: "Something only an older helper says"})
  assert.equal(state.errorText, "Something only an older helper says")
}
{
  const state = engine({viewState: "nearby"})
  state.handleEvent({event: "error", code: "invalid_command", message: "Invalid backend command"})
  assert.equal(state.errorText, "Nearby could not handle a request")
}
{
  const state = engine({viewState: "incoming_pin_edit", incomingPinUpdating: true, pendingIncomingPinEnabled: true})
  state.handleEvent({event: "incoming_pin_update_failed", code: "pin_update_failed", message: "Unable to update incoming PIN"})
  assert.equal(state.incomingPinError, "Unable to update incoming PIN")
}

// The receiver can stop a transfer it accepted. The command names the session
// on screen, and the helper's incoming_cancelled finishes it like a cancel from
// the sender.
{
  const state = engine({viewState: "receiving", activeIncomingSession: "rx"})
  state.cancelIncoming()
  assert.deepEqual(JSON.parse(JSON.stringify(state.sent)), [{command: "cancel_incoming", session_id: "rx"}])
  assert.equal(state.viewState, "receiving", "the view changes when the helper confirms")
  state.handleEvent({event: "incoming_cancelled", sessionId: "rx"})
  assert.equal(state.viewState, "error")
  assert.equal(state.errorText, "Transfer cancelled")
  assert.equal(state.activeIncomingSession, "")
}
{
  // Before its first progress event a receive has no session to name.
  const state = engine({viewState: "receiving", activeIncomingSession: ""})
  state.cancelIncoming()
  assert.equal(state.sent.length, 0)
}

// A command too large for the helper is refused here. It used to reach the
// helper, which rejected it, leaving pendingOutgoing set: every later send
// then did nothing until the helper restarted.
{
  const state = engine({viewState: "target"})
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: '"'.repeat(1024 * 1024)})
  assert.equal(state.sent.length, 0, "text that grows past the limit when encoded must not be sent")
  assert.equal(state.pendingOutgoing, null)
  assert.equal(state.viewState, "error")
  assert.match(state.errorText, /maximum 1 MiB/)
  state.finishTerminal()
  state.beginOutgoing({kind: "text", device: state.selectedDevice, text: "next"})
  assert.equal(state.sent.at(-1).command, "send_text", "the next send must still work")
}
{
  const state = engine({viewState: "target"})
  const paths = Array.from({length: 40000}, (_, i) => `/home/someone/photos/2026/holiday/picture-${i}.jpg`)
  state.beginOutgoing({kind: "files", device: state.selectedDevice, paths})
  assert.equal(state.sent.length, 0, "a selection too long for one command must not be sent")
  assert.equal(state.pendingOutgoing, null)
  assert.equal(state.errorText, "Too many files or long names: the offer exceeds 2 MiB")
}
{
  // Should the helper refuse one anyway, the send does not stay pending.
  const state = engine({viewState: "sending", outgoingTransferId: "tx",
    pendingOutgoing: {kind: "text", device: {fingerprint: "phone"}, text: "x"}})
  state.handleEvent({event: "error", code: "command_too_long", message: "Backend command exceeds 2 MiB limit"})
  assert.equal(state.pendingOutgoing, null)
}

// A session that ended must not be adopted by the next receive: a late event
// would leave the panel ignoring the real session and stuck on receiving.
{
  const state = engine({viewState: "receiving", activeIncomingSession: "A"})
  state.handleEvent({event: "incoming_cancelled", sessionId: "A"})
  state.handleEvent(incoming("B"))
  state.acceptIncoming()
  state.handleEvent({event: "incoming_accepted", requestId: "B"})
  state.handleEvent({event: "incoming_progress", sessionId: "A", name: "old", sender: "x", bytes: 0, total: 10})
  assert.equal(state.activeIncomingSession, "")
  state.handleEvent({event: "incoming_progress", sessionId: "B", name: "new", sender: "y", bytes: 5, total: 10})
  state.handleEvent({event: "incoming_done", sessionId: "B"})
  assert.equal(state.viewState, "success")
}

// Opening and withdrawing requests in a burst raises one notification. The
// requests still reach the panel, and the next one after the pause notifies.
{
  const clock = {now: 1000}
  const state = engine({viewState: "nearby", anyViewOpen: false, openViewCount: 0, Date: {now: () => clock.now}})
  for (let i = 0; i < 200; i++) {
    state.handleEvent(incoming("burst-" + i, "x"))
    state.handleEvent({event: "incoming_expired", requestId: "burst-" + i})
    clock.now += 10
  }
  assert.equal(state.notified.length, 1)
  clock.now += 5000
  state.handleEvent(incoming("later", "x"))
  assert.equal(state.notified.length, 2)
  assert.equal(state.incoming.requestId, "later")
}

// The result of a receive points at what it saved: one file, the single
// top-level folder the sender chose, or else the save folder itself. Only a
// result on screen is offered, and the row disappears with it.
{
  const save = "/home/someone/Downloads"
  const run = (files, initial = {}) => {
    const state = engine({viewState: "receiving", saveDirectory: save, ...initial})
    for (const file of files) state.handleEvent(received("a", file))
    state.handleEvent({event: "incoming_done", sessionId: "a"})
    return state
  }
  const folder = run([`${save}/Trip/a.jpg`, `${save}/Trip/sub/b.jpg`])
  assert.deepEqual([folder.receivedShowMode, folder.receivedShowPath], ["item", `${save}/Trip`],
    "a received folder is selected, not the folder it landed in")
  assert.equal(folder.receivedFile, "", "several files still keep the plain result")
  assert.equal(folder.cursors.at(-1), 1, "Done, under the folder row, is the default action")

  const loose = run([`${save}/a.jpg`, `${save}/b.jpg`])
  assert.deepEqual([loose.receivedShowMode, loose.receivedShowPath], ["folder", save],
    "several loose files open the save folder")
  const mixed = run([`${save}/Trip/a.jpg`, `${save}/b.jpg`])
  assert.deepEqual([mixed.receivedShowMode, mixed.receivedShowPath], ["folder", save])
  const outside = run(["/elsewhere/a.jpg", "/elsewhere/b.jpg"])
  assert.deepEqual([outside.receivedShowMode, outside.receivedShowPath], ["folder", save],
    "a path outside the save folder is never offered")

  const nested = run([`${save}/Trip/only.jpg`])
  assert.deepEqual([nested.receivedShowMode, nested.receivedShowPath], ["item", `${save}/Trip/only.jpg`],
    "a single file is selected even inside a received folder")

  // The count belongs to the session: the next receive starts its own target.
  const next = run([`${save}/Trip/a.jpg`, `${save}/Trip/b.jpg`])
  next.viewState = "receiving"
  next.handleEvent(received("b", `${save}/c.jpg`))
  next.handleEvent(received("b", `${save}/d.jpg`))
  next.handleEvent({event: "incoming_done", sessionId: "b"})
  assert.deepEqual([next.receivedShowMode, next.receivedShowPath], ["folder", save])

  const held = run([`${save}/a.jpg`], {pendingOutgoing: {kind: "text"}})
  assert.equal(held.receivedShowPath, "", "a result held behind a send never reached the screen")

  const shown = run([`${save}/a.jpg`])
  shown.showReceivedInFolder()
  assert.deepEqual(Array.from(shown.notified.at(-1)), ["/plugin/bin/nearby-show-file", "item", `${save}/a.jpg`],
    "the path reaches the script as one argument, never through a shell")
}

// A finished transfer is announced when the panel is not showing its result,
// and only a finished receive can reopen it.
{
  const save = "/home/someone/Downloads"
  const closed = {anyViewOpen: false, openViewCount: 0, saveDirectory: save}
  const accepted = initial => {
    const state = engine({viewState: "nearby", ...initial})
    state.handleEvent(incoming("req"))
    state.acceptIncoming()
    state.handleEvent({event: "incoming_accepted", requestId: "req"})
    state.notified.length = 0
    return state
  }

  const done = accepted(closed)
  done.handleEvent(received("s1", `${save}/photo.jpg`))
  done.handleEvent({event: "incoming_done", sessionId: "s1"})
  const doneNotices = done.notified.filter(command => command[0] !== "/plugin/bin/nearby-show-file")
  assert.equal(doneNotices.length, 1)
  assert.deepEqual(Array.from(doneNotices[0]), Model.panelNotificationCommand("showResult", "s1", [
    "--app-name", "Nearby", "--urgency", "normal", "Received", "From Phone: req.txt",
  ]), "a finished receive names what arrived and from whom, and its click reopens the result")

  const summoned = []
  done.shell = {summon: (id, args) => { summoned.push([id, args]); return true }}
  assert.equal(done.showReceivedResult("s1"), "ok")
  assert.equal(done.showReceivedResult("other"), "expired")
  assert.equal(done.showReceivedResult(""), "expired")
  done.finishTerminal()
  assert.equal(done.showReceivedResult("s1"), "expired", "a dismissed result opens nothing")
  assert.equal(summoned.length, 1)

  const watched = accepted({saveDirectory: save})
  watched.handleEvent(received("s2", `${save}/photo.jpg`))
  watched.handleEvent({event: "incoming_done", sessionId: "s2"})
  assert.deepEqual(notificationTitles(watched), [], "a result the open panel shows needs no notification")

  // Open is not enough: a result held behind a newer request never showed.
  const behind = accepted({saveDirectory: save})
  behind.handleEvent(received("s5", `${save}/photo.jpg`))
  behind.handleEvent(incoming("later"))
  behind.notified.length = 0
  behind.handleEvent({event: "incoming_done", sessionId: "s5"})
  assert.equal(behind.viewState, "incoming")
  assert.deepEqual(notificationTitles(behind), ["Received"], "a result the panel did not show is still announced")
  assert.equal(behind.showReceivedResult("s5"), "expired", "and its click has no result to reopen")

  const failed = accepted(closed)
  failed.handleEvent({event: "incoming_progress", sessionId: "s3", name: "a.txt", sender: "Phone", bytes: 1, total: 2})
  failed.handleEvent({event: "incoming_failed", sessionId: "s3", code: "disk_full", message: "No space left"})
  assert.deepEqual(notificationCommands(failed).map(command => command.slice(5)), [[
    "Transfer failed", Model.failureText("disk_full", "", strings),
  ]], "a failed receive says why, with no click action")

  const cancelled = accepted(closed)
  cancelled.handleEvent({event: "incoming_progress", sessionId: "s4", name: "a.txt", sender: "Phone <b>", bytes: 1, total: 2})
  cancelled.handleEvent({event: "incoming_cancelled", sessionId: "s4"})
  assert.deepEqual(notificationCommands(cancelled).map(command => command.slice(5)), [[
    "Transfer cancelled", "from Phone &lt;b&gt;",
  ]], "peer text in a notification stays escaped")

  const sending = engine(closed)
  sending.beginOutgoing({kind: "text", device: sending.selectedDevice, text: "hi"})
  const id = sending.outgoingTransferId
  sending.handleEvent({event: "outgoing_preparing", transferId: id, name: "Trip", count: 2, total: 10, target: "Phone"})
  sending.handleEvent({event: "outgoing_progress", transferId: id, name: "Trip/b.jpg", bytes: 5, total: 10, target: "Phone"})
  sending.handleEvent({event: "outgoing_done", transferId: id, target: "Phone"})
  assert.deepEqual(notificationCommands(sending), [[
    "omarchy-notification-send", "--app-name", "Nearby", "--urgency", "normal", "Sent", "To Phone: Trip + 1 more",
  ]], "a finished send names the selection, not the last file, and has nothing to reopen")

  const declined = engine(closed)
  declined.beginOutgoing({kind: "text", device: declined.selectedDevice, text: "hi"})
  declined.handleEvent({event: "outgoing_failed", transferId: declined.outgoingTransferId, code: "declined", message: "Declined"})
  assert.deepEqual(notificationCommands(declined).map(command => command.slice(5)), [[
    "Transfer failed", Model.failureText("declined", "", strings),
  ]])

  const cancelledHere = engine({saveDirectory: save})
  cancelledHere.beginOutgoing({kind: "text", device: cancelledHere.selectedDevice, text: "hi"})
  cancelledHere.handleEvent({event: "outgoing_cancelled", transferId: cancelledHere.outgoingTransferId})
  assert.deepEqual(notificationTitles(cancelledHere), [], "a cancel the open panel shows needs no notification")
}
assert.match(source, /IpcHandler\s*\{[\s\S]*?function showResult\(sessionId: string\): string \{ return root\.showReceivedResult\(sessionId\) \}/,
  "the click action of a finished receive must reach the service")

// Discovery reports whether anything was found, which only the device list
// shows. A phone announcing itself while a result, a request or a transfer is
// on screen must not retitle it "Ready".
{
  const phone = {alias: "Phone", fingerprint: "phone-fp", deviceType: "mobile", ip: "192.0.2.2", port: 53317, protocol: "https"}
  const save = "/home/someone/Downloads"
  const result = engine({viewState: "receiving", saveDirectory: save})
  result.handleEvent(received("a", `${save}/photo.jpg`))
  result.handleEvent({event: "incoming_done", sessionId: "a"})
  assert.equal(result.statusText, "Received")
  result.handleEvent({event: "device", device: phone})
  result.handleEvent({event: "peer_snapshot", devices: [phone]})
  assert.equal(result.statusText, "Received", "a device announcing itself must not retitle the result")
  assert.equal(result.devices.length, 1, "the device list still follows discovery")

  const request = engine({viewState: "nearby"})
  request.handleEvent(incoming("req"))
  const header = request.statusText
  request.handleEvent({event: "device", device: phone})
  assert.equal(request.statusText, header, "a pending request keeps its header")

  const list = engine({viewState: "nearby"})
  list.handleEvent({event: "device", device: phone})
  assert.equal(list.statusText, "Ready", "the device list still reports what was found")
  list.handleEvent({event: "peer_snapshot", devices: []})
  assert.equal(list.statusText, "Looking nearby…")
}

// A received link opens only when chosen, only while its text is on screen,
// and through Omarchy's browser launcher as one argument.
{
  const state = engine({viewState: "nearby"})
  state.handleEvent({event: "incoming_text", sessionId: "t1", sender: "Phone", text: "https://omarchy.org/manual"})
  assert.equal(state.viewState, "text")
  state.notified.length = 0
  state.openReceivedLink()
  assert.deepEqual(state.notified.map(command => Array.from(command)), [["omarchy-launch-browser", "https://omarchy.org/manual"]])

  state.notified.length = 0
  state.viewState = "success"
  state.openReceivedLink()
  assert.deepEqual(state.notified, [], "a link that is no longer on screen does not open")

  const plain = engine({viewState: "nearby"})
  plain.handleEvent({event: "incoming_text", sessionId: "t2", sender: "Phone", text: "Dinner at 8? https://example.com"})
  plain.notified.length = 0
  plain.openReceivedLink()
  assert.deepEqual(plain.notified, [], "text that is not exactly one link opens nothing")
}

// Helper stderr is logged by severity, never as a blanket warning: routine
// discovery traces (peer aliases and addresses among them) go to debug.
{
  for (const label of ["nearby backend", "nearby helper repair"]) {
    assert.ok(source.includes(`root.logHelperLine("${label}", line)`),
      `${label} stderr must go through logHelperLine`)
  }
  assert.doesNotMatch(source, /stderr:[^\n]*console\.warn/, "no stderr reader may warn about every line")

  const logged = []
  const logHelperLine = new Function("Model", "console", `return ${extractFunction("logHelperLine")}`)(Model, {
    debug: (...args) => logged.push(["debug", ...args]),
    warn: (...args) => logged.push(["warn", ...args]),
  })
  logHelperLine("nearby backend", "peer registered: Phone")
  logHelperLine("nearby backend", "HTTP fallback failed: scan aborted")
  assert.deepEqual(logged, [
    ["debug", "nearby backend", "peer registered: Phone"],
    ["warn", "nearby backend", "HTTP fallback failed: scan aborted"],
  ])
}

// Preparation owns the view before the first registration or directory walk.
{
  const state = engine()
  state.beginOutgoing({kind:"files", device:state.selectedDevice, paths:["/tmp/item"]})
  const id = state.outgoingTransferId
  assert.equal(state.viewState, "sending")
  state.handleEvent(incoming("later"))
  state.acceptIncoming()
  assert.equal(state.viewState, "sending")
  assert.equal(state.sent.some(command => command.command === "accept"), false)
  state.cancelOutgoing()
  assert.deepEqual(state.sent.at(-1), {command:"cancel_outgoing", transfer_id:id})
  state.handleEvent({event:"outgoing_cancelled", transferId:id})
  assert.equal(state.viewState, "incoming")
  state.acceptIncoming()
  state.handleEvent({event:"incoming_accepted", requestId:"later", sessionId:"session"})
  state.cancelIncoming()
  assert.deepEqual(state.sent.at(-1), {command:"cancel_incoming", session_id:"session"})
}
{
  const state = engine()
  state.handleEvent(incoming("a"))
  state.acceptIncoming()
  state.handleEvent(incoming("b"))
  state.handleEvent({event:"incoming_expired",requestId:"a"})
  assert.equal(state.viewState,"incoming")
  assert.equal(state.incoming.requestId,"b")
}
{
  const state = engine()
  state.beginOutgoing({kind:"text",device:state.selectedDevice,text:'"'.repeat(1047800)})
  assert.equal(state.sent.length,1)
  state.handleEvent({event:"outgoing_pin_required",transferId:state.outgoingTransferId})
  state.retryWithPin("x".repeat(4096))
  assert.equal(state.sent.length,1)
  assert.equal(state.pendingOutgoing,null)
  assert.equal(state.viewState,"error")
}
{
  const state = engine({devices:[{alias:"Old"}]})
  state.handleBackendExit(1)
  assert.equal(state.devices.length,0)
  assert.equal(state.selectedDevice,null)
  assert.equal(state.viewState,"nearby")
  state.chooseDevice(0)
  assert.equal(state.viewState,"nearby")
}
{
  const state = engine({helperVersion:"1.2.10",statusText:"Ready"})
  assert.equal(state.startHelperUpdate(),"ok")
  assert.equal(state.startHelperUpdate(),"busy")
  state.handleUpdaterEvent({event:"done", version:"1.2.10"})
  state.finishHelperUpdate(0)
  assert.equal(state.helperVersion,"1.2.10")
  assert.equal(state.statusText,"Ready")
  assert.equal(engine({shutdownPending:true}).toggleReceiver(),"busy")
  assert.equal(engine({shell:null}).toggleReceiver(),"rejected")
  assert.equal(engine({receiverEnabled:false,shell:{updateEntryInline:()=>false}}).toggleReceiver(),"rejected")
}
{
  const state = engine({backendAcceptedThisRun:false})
  state.handleEvent({event:"startup_failed",code:"helper_unavailable"})
  state.handleBackendExit(1)
  assert.equal(state.helperUpdateOffered,true)
  assert.match(state.helperUpdateDetail,/Retry helper/)
  assert.equal(state.backendRestart.attempts,0)
}
{
  const state = engine()
  state.beginOutgoing({kind:"files",device:state.selectedDevice,paths:["a","b","c"]})
  const transferId = state.outgoingTransferId
  state.handleEvent({event:"outgoing_preparing",transferId,name:"a",target:"Phone",count:3})
  assert.equal(state.sentSummary,"a + 2 more")
  state.handleEvent({event:"outgoing_accepted",transferId,name:"b",count:2})
  assert.equal(state.sentSummary,"b + 1 more")
  assert.equal(state.transferPeer,"Phone")
}

console.log("service state tests passed")
