const assert = require("node:assert/strict")
const fs = require("node:fs")
const vm = require("node:vm")
const Model = require("../Model.js")
const strings = require("./strings-stub.js")

const source = fs.readFileSync(require.resolve("../Panel.qml"), "utf8")

// The bar builds one widget per monitor (Variants over Quickshell.screens).
// Anything there can only be one of belongs to the service, which the shell
// loads once. When the widget owned the helper, the second monitor's copy lost
// the race for the LocalSend port and reported a receiver that could not
// start while the first copy was holding it.
assert.equal(source.includes("omarchy-nearby-helper"), false,
  "the widget must not spawn the helper: one would be started per monitor")
assert.equal(source.includes("IpcHandler"), false,
  "the widget must not register an IPC target: one handler would be registered per monitor")
assert.match(source, /bar\.shell\.serviceFor\(manifestPluginId\)/,
  "the widget must read its state from the single service instance")
assert.match(source, /manageIpc:\s*false/,
  "the base panel's IPC handler must stay off so the service owns the target")
assert.match(source, /barIconColor:\s*root\.receiverEnabled\s*\?\s*barForeground\s*:\s*Qt\.darker\(barForeground,\s*1\.55\)/,
  "the bar icon must dim when receiver is disabled")
assert.match(source, /BarIconButton[\s\S]*?foreground:\s*root\.barIconColor/,
  "the bar icon button must use barIconColor")
assert.match(source, /readonly property bool barIconActive:\s*root\.incoming !== null \|\| root\.viewState === "receiving" \|\| root\.viewState === "sending" \|\| root\.viewState === "pin"/,
  "bar active state must cover incoming requests and transfers")
assert.match(source, /active:\s*root\.barIconActive/,
  "the bar button must use the shared active state")
assert.match(source, /color:\s*root\.barIconActive\s*\?\s*root\.urgent\s*:\s*root\.barIconColor/,
  "the custom bar logo must use the urgent color while active")
assert.match(source, /visible:root\.incomingTextSender!==""[^\n]*strings\.t\("transfer\.from", \[root\.incomingTextSender\]\)/,
  "received text must name its own sender, not the peer of a later transfer")
assert.equal((source.match(/root\.failTextCopy\(strings\.t\("clipboard\.copyTextMissing"\)\)/g) || []).length, 2,
  "a failed text copy must keep the text, whether wl-copy is missing or exits with an error")
assert.match(source, /onTabRequested:\s*function\(direction\)\s*\{\s*root\.switchPanel\(direction\)\s*\}/,
  "Tab must move to the neighbouring bar panel, as it does in Omarchy's own panels")
for (const match of source.matchAll(/\bduration\s*:\s*([^;}\n]+)/g)) {
  assert.match(match[1], /^Style\.duration\(\d+\)/,
    "every animation must follow the user's animation setting through Style.duration")
}
assert.doesNotMatch(source, /Easing\.In[A-Z]/, "Omarchy's motion guidance rules out ease-in curves")
assert.equal(source.includes("Qt.ImhDigitsOnly"), false,
  "the outgoing PIN prompt must accept the same text values as LocalSend")
assert.equal(source.includes("RegularExpressionValidator { regularExpression: /[0-9]*/ }"), false,
  "the outgoing PIN prompt must not silently reject non-numeric PINs")
assert.doesNotMatch(source, /id:\s*pinInput[^\n]*maximumLength:\s*32/,
  "the outgoing PIN prompt must not retain its old 32-character limit")
for (const owned of ["backendRestart", "receiverShutdownFallback", "handleEvent(", "handleBackendExit("]) {
  assert.equal(source.includes(owned), false,
    `${owned} is engine state and must not be duplicated per monitor`)
}

// Cursor position and popup focus are genuinely per monitor and stay here.
assert.match(source, /onCursorRequested\(index\)\s*\{\s*root\.selectedIndex = index\s*\}/,
  "the engine asks each view to move its own cursor rather than holding one")
assert.match(source, /onOpenedChanged[\s\S]*?if \(root\.viewState==="pin"\) pinInput\.forceActiveFocus\(\)/,
  "reopening a pending PIN prompt must restore focus to its input")
assert.match(source, /onOpenedChanged:[\s\S]*?else \{ clearSecretInputs\(\); syncOpenState\(\) \}/,
  "closing a popup must clear locally retained PIN values")
assert.match(source, /Component\.onDestruction:\s*if \(engine && viewRegistered\) engine\.viewClosed\(\)/,
  "a view torn down while open must release its claim on discovery")
assert.match(source, /viewState === "incoming_pin_settings"\) return incomingPinEnabled \? strings\.t\("hero.protectionEnabled"\) : strings\.t\("hero.protectionDisabled"\)/,
  "PIN settings must expose their state in the hero instead of repeating it in the body")
assert.match(source, /PanelSectionHeader \{ visible:root\.receiverSettingsShown; text:strings\.t\("section\.receiveSettings"\)/,
  "the receiver settings sit under a section of their own")
// Rescan is a hero action beside the switch, reachable by pointer and keyboard.
{
  const rescan = source.match(/PanelActionButton \{[\s\S]*?\n\s*\}/)
  assert.notEqual(rescan, null, "Rescan must be a hero action")
  for (const part of [
    'visible: root.receiverSettingsShown', 'tooltipText: strings.t("action.rescanTooltip")',
    'hasCursor: root.cursorActive && root.selectedIndex === root.rescanIndex',
    'root.noteHover(on, root.rescanIndex)', 'onClicked: root.forceFullDiscovery()',
  ]) assert.ok(rescan[0].includes(part), `Rescan hero action must have ${part}`)
}
for (const match of source.matchAll(/Button \{[^\n]*text:strings\.t\("action\.done"\)[^\n]*/g))
  assert.match(match[0], /iconText:"[^"]+"/, "Done carries an icon like the Copy beside it")
assert.equal(source.includes('PanelSectionHeader { text: "NEARBY"'), false,
  "the device section must not repeat the panel title")
assert.equal(source.includes('text:root.incomingPinEnabled?"PIN protection is enabled"'), false,
  "PIN settings must not repeat the state already shown in the hero")
assert.equal((source.match(/text:strings\.t\("action.back"\)/g) || []).length, 2,
  "the device actions and PIN settings screens both need a visible mouse exit")

assert.equal(source.includes("closeStdin"), false, "Quickshell Process does not expose closeStdin")
assert.match(source, /onStarted:\s*\{[^}]*write\(root\.incomingText\);\s*stdinEnabled=false\s*\}/,
  "clipboard writer must close stdin after writing so wl-copy can finish")
assert.match(source, /onExited:\s*function\(code\)\s*\{\s*stdinEnabled=true;/,
  "clipboard writer must re-enable stdin for the next copy")
assert.match(source, /onExited: function\(code\) \{ stdinEnabled=true; if\(root\.viewState!=="text"\)return;/,
  "late wl-copy completion must not reopen a text result after the user exits")

assert.equal(source.includes("zenity"), false,
  "files are chosen with omarchy-file-select, which Omarchy ships, rather than zenity")
assert.match(source, /command:\s*\["omarchy-file-select"/,
  "the file chooser must be omarchy-file-select")
assert.equal(/code\s*===?\s*127/.test(source), false,
  "no shell runs on our behalf, so a missing command never reports exit code 127")
// The update row retries the immutable helper selected by the checkout when
// automatic resolution cannot prepare a compatible cached binary. It keeps
// the repository and recovery command for failures the action cannot cover.
assert.match(source, /id: helperUpdate[\s\S]*?visible: root\.helperUpdateOffered/,
  "the update row must appear exactly when the engine says the helper needs one")
assert.match(source, /text: root\.helperUpdating \? strings\.t\("helper.preparing"\) : \(root\.helperUpdateError!=="" \? strings\.t\("helper.tryAgain"\) : strings\.t\("helper.retry"\)\)/,
  "the button must name the retry after a failure, and say it is working while it works")
assert.match(source, /enabled:!root\.helperUpdating/,
  "a second press while helper repair runs must not start a second download")
assert.match(source, /visible:root\.helperUpdateError!==""[\s\S]*?root\.updateCommand[\s\S]*?onClicked:root\.copyUpdateCommand\(\)[\s\S]*?onClicked:root\.copyRepositoryLink\(\)/,
  "a failed update must offer the command that fixes it, not only the repository link")
assert.match(source, /text:strings\.t\("helper.copyCommand"\)[^\n]*hasCursor:[^\n]*helperCopyCommandIndex[^\n]*onHovered:[^\n]*helperCopyCommandIndex/,
  "the copy-command fallback must participate in keyboard and hover navigation")
assert.match(source, /text:strings\.t\("helper.copyLink"\)[^\n]*hasCursor:[^\n]*helperCopyLinkIndex[^\n]*onHovered:[^\n]*helperCopyLinkIndex/,
  "the copy-link fallback must participate in keyboard and hover navigation")
assert.match(source, /readonly property string repositoryUrl: "https:\/\/github\.com\/jfg96\/omarchy-nearby"/,
  "the fallback link must point at the plugin repository")
assert.equal(source.includes("install.sh"), false,
  "the removed standalone installer must not remain in the panel")

// The popup used to say the same thing three times: the hero, the device
// empty-state line, and the update row all rendered the version mismatch, and
// the hero cropped its copy mid-word.
assert.match(source, /if \(!backendReady\) return statusText/,
  "the hero must show the short status, not the full error sentence")
assert.equal(source.includes("return errorText || statusText"), false,
  "the hero must not fall back to the long error text")
assert.match(source, /text: root\.helperBlocksNearby \? strings\.t\("section.helper"\) : strings\.t\("section.devices"\)/,
  "a view owned by the helper failure must not head its section DEVICES")
assert.match(source, /visible: root\.devices\.length===0 && !root\.helperBlocksNearby/,
  "the device empty-state line must not repeat the error the update row states")
assert.equal((source.match(/root\.helperUpdateDetail/g) || []).length, 1,
  "the versions belong in one place: the engine's detail line, rendered once")

assert.match(source, /text:root\.updateCommand; elide:Text\.ElideMiddle/,
  "the Omarchy update command must elide rather than wrap")
assert.doesNotMatch(source, /text:root\.updateCommand[^\n]*WrapAnywhere/,
  "the update command must stay on one visual line")

// Every hover handler must go through noteHover. The originals only handled
// enter, so `hasCursor` stayed on the last button the pointer crossed and the
// popup showed a highlight the mouse had already left.
assert.equal((source.match(/onHovered/g) || []).length,
  (source.match(/root\.noteHover\(/g) || []).length,
  "a hover handler that does not release the cursor leaves the button lit after the pointer goes")
assert.doesNotMatch(source, /onHovered[^\n]*if\s*\(v\)\s*\{\s*root\.cursorActive=true/,
  "taking the cursor on enter without releasing it on leave is the bug this replaced")

for (const launcher of ["picker", "folderPicker", "downloadDirPicker", "clipboardImage", "clipboard", "clipboardWriter", "textCopier", "fileCopier"]) {
  assert.match(source, new RegExp(`onRunningChanged:\\s*if\\s*\\(!running && !${launcher}\\.launched`),
    `${launcher} must report a command that never launched, which Quickshell signals by ` +
    "returning running to false without an exit code")
}

for (const [failure, description] of [
  ["Clipboard is empty", "clipboard read"],
  ["wl-paste is required to read the clipboard", "missing wl-paste"],
  ["Could not read the picture on the clipboard", "clipboard picture read"],
  ["wl-copy is required to copy received text", "clipboard write"],
  ["The file chooser could not be started", "missing file chooser"],
  ["The file chooser did not open", "file chooser fault"],
]) {
  const key = Object.keys(require("../i18n/en.json")).find(key => strings.t(key) === failure)
  assert.ok(key, `${description} must have an English catalogue entry`)
  // A failed text copy goes through failTextCopy, which keeps the text and
  // then raises the same failure.
  assert.ok(source.includes(`failWith(strings.t("${key}"))`) || source.includes(`failTextCopy(strings.t("${key}"))`),
    `${description} errors must be raised through failWith`)
}

function extractFunction(name) {
  const marker = `function ${name}`
  const start = source.indexOf(marker)
  assert.notEqual(start, -1, `Panel.qml must define ${name}`)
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

const functionNames = [
  "syncOpenState", "toggleReceiver", "startDiscovery", "forceFullDiscovery",
  "chooseDevice", "acceptIncoming", "declineIncoming", "finishText", "finishTerminal",
  "cancelOutgoing", "cancelIncoming", "cancelPin", "retryWithPin", "failWith", "noteTextCopied", "beginOutgoing",
  "openIncomingPinSettings", "beginIncomingPinEdit", "requestDisableIncomingPin",
  "cancelIncomingPinSettings", "submitIncomingPin", "confirmDisableIncomingPin",
  "clearSecretInputs",
  "goBack", "selectFiles", "selectFolder", "chooseDownloadDir", "useDownloads", "sendClipboard", "copyReceivedText", "copyReceivedFile", "moveCursor", "activateCursor",
  "retryHelper", "copyText", "copyUpdateCommand", "copyRepositoryLink", "noteHover", "showReceivedInFolder", "openReceivedLink",
]

// Every call the view makes has to land on the shared engine, so the stub
// records rather than implements.
function stubEngine() {
  const calls = []
  const record = name => (...args) => { calls.push([name, ...args]); return undefined }
  return {
    calls,
    toggleReceiver: record("toggleReceiver"),
    startDiscovery: record("startDiscovery"),
    forceFullDiscovery: record("forceFullDiscovery"),
    chooseDevice: record("chooseDevice"),
    clearTarget: record("clearTarget"),
    acceptIncoming: record("acceptIncoming"),
    declineIncoming: record("declineIncoming"),
    finishText: record("finishText"),
    finishTerminal: record("finishTerminal"),
    showReceivedInFolder: record("showReceivedInFolder"),
    openReceivedLink: record("openReceivedLink"),
    cancelOutgoing: record("cancelOutgoing"),
    cancelIncoming: record("cancelIncoming"),
    cancelPin: record("cancelPin"),
    retryWithPin: record("retryWithPin"),
    openIncomingPinSettings: record("openIncomingPinSettings"),
    beginIncomingPinEdit: record("beginIncomingPinEdit"),
    requestDisableIncomingPin: record("requestDisableIncomingPin"),
    cancelIncomingPinSettings: record("cancelIncomingPinSettings"),
    submitIncomingPin: record("submitIncomingPin"),
    confirmDisableIncomingPin: record("confirmDisableIncomingPin"),
    failWith: record("failWith"),
    noteTextCopied: record("noteTextCopied"),
    beginOutgoing: record("beginOutgoing"),
    startHelperUpdate: record("startHelperUpdate"),
    useDownloads: record("useDownloads"),
    viewOpened: record("viewOpened"),
    viewClosed: record("viewClosed"),
  }
}

// The row index of the update button is a binding, not a function, so it is
// pulled out of the source and evaluated rather than restated here: a copy of
// the expression could not catch it drifting away from the order the panel
// actually draws, which is the whole point of asserting on it.
function intBindingExpression(name) {
  const match = source.match(new RegExp(
    `readonly property int ${name}:\\s*([\\s\\S]*?)(?=\\n\\s*(?:readonly property|property |//))`))
  assert.notEqual(match, null, `Panel.qml must bind ${name}`)
  return match[1].trim()
}

function bindingExpression(type, name) {
  const match = source.match(new RegExp(`readonly property ${type} ${name}:\\s*([^\\n]+)`))
  assert.notEqual(match, null, `Panel.qml must bind ${name}`)
  return match[1].trim()
}

function panel(initial = {}) {
  const closes = []
  const engine = initial.engine === undefined ? stubEngine() : initial.engine
  const context = {
    Model,
    strings,
    Qt: {callLater: callback => callback()},
    engine,
    picker: {running: false, launched: false},
    folderPicker: {running: false, launched: false},
    downloadDirPicker: {running: false, launched: false},
    downloadDir: "",
    clipboardImage: {running: false, launched: false},
    clipboard: {running: false, launched: false},
    clipboardWriter: {running: false, launched: false},
    textCopier: {running: false, launched: false, payload: ""},
    fileCopier: {running: false, launched: false, path: ""},
    receivedFile: "",
    receivedShowPath: "",
    incomingText: "",
    copyNote: "",
    helperUpdateOffered: false,
    helperUpdateError: "",
    updateCommand: "omarchy plugin update oma.nearby",
    repositoryUrl: "https://github.com/jfg96/omarchy-nearby",
    pinInput: {text: "", forceActiveFocus: () => {}},
    incomingPinInput: {text: "", forceActiveFocus: () => {}},
    keyCatcher: {forceActiveFocus: () => {}},
    close: () => closes.push(true),
    moduleName: "oma.nearby",
    settings: {},
    opened: true,
    viewRegistered: false,
    selectedIndex: 0,
    cursorActive: false,
    devices: [],
    selectedDevice: {fingerprint: "phone", alias: "Phone"},
    viewState: "target",
    receiverEnabled: true,
    backendReady: true,
    incomingPinEnabled: false,
    ...initial,
  }
  context.engine = engine
  for (const name of ["receivedShowable", "resultRowShown"]) {
    Object.defineProperty(context, name, {
      enumerable: true,
      get: () => vm.runInNewContext(`(${bindingExpression("bool", name)})`, context),
    })
  }
  Object.defineProperty(context, "receivedLink", {
    enumerable: true,
    get: () => vm.runInNewContext(`(${bindingExpression("var", "receivedLink")})`, context),
  })
  Object.defineProperty(context, "receiverSettingsShown", {
    enumerable: true,
    get: () => vm.runInNewContext(`(${bindingExpression("bool", "receiverSettingsShown")})`, context),
  })
  for (const name of ["rescanIndex", "saveToIndex", "useDownloadsIndex", "incomingPinIndex", "helperUpdateIndex", "helperCopyCommandIndex", "helperCopyLinkIndex"]) {
    const expression = intBindingExpression(name)
    Object.defineProperty(context, name, {
      enumerable: true,
      get: () => vm.runInNewContext(`(${expression})`, context),
    })
  }
  vm.createContext(context)
  vm.runInContext(functionNames.map(extractFunction).join("\n"), context)
  context.closes = closes
  return context
}

// A failed update adds two recovery controls after the retry button. Both have
// to be reachable and activatable without a pointer.
{
  const state = panel({
    viewState: "nearby", devices: [], backendReady: false, helperUpdateOffered: true,
    helperUpdateError: "offline", selectedIndex: 0,
  })
  assert.equal(state.helperUpdateIndex, 0)
  assert.equal(state.helperCopyCommandIndex, 1)
  assert.equal(state.helperCopyLinkIndex, 2)

  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 1)
  state.activateCursor()
  assert.equal(state.textCopier.payload, state.updateCommand)

  state.textCopier.running = false
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, 2)
  state.activateCursor()
  assert.equal(state.textCopier.payload, state.repositoryUrl)
}

function callNames(state) {
  return state.engine.calls.map(call => call[0])
}

{
  const state = panel({viewState: "nearby", devices: [{alias: "A"}, {alias: "B"}], selectedIndex: 0})
  state.activateCursor()
  assert.deepEqual(state.engine.calls.at(-1), ["chooseDevice", 0])
  state.selectedIndex = -1
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "toggleReceiver",
    "the cursor above the list is the receiver switch")
  state.selectedIndex = -2
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "forceFullDiscovery",
    "the hero entry left of the switch is Rescan")
  state.selectedIndex = 2
  state.activateCursor()
  assert.equal(state.downloadDirPicker.running, true,
    "the first setting after the devices opens the folder chooser")
  state.selectedIndex = 3
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "openIncomingPinSettings",
    "the setting after the folder opens incoming PIN settings")
  state.selectedIndex = 2
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 3, "the PIN row must be reachable from the keyboard")
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 3, "the PIN row is the last stop when no update is offered")
}

// The hero holds Rescan and the switch side by side: left and right move
// between them, down leaves the hero for the first entry, and up comes back
// to the switch.
{
  const state = panel({viewState: "nearby", devices: [{alias: "A"}], selectedIndex: -1})
  state.moveCursor(-1, 0)
  assert.equal(state.selectedIndex, -2, "left of the switch is Rescan")
  state.moveCursor(-1, 0)
  assert.equal(state.selectedIndex, -2, "Rescan is the first hero stop")
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, -1)
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, -1, "the switch is the last hero stop")
  state.selectedIndex = -2
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 0, "down from Rescan starts the list, not at the switch")
  state.moveCursor(0, -1)
  assert.equal(state.selectedIndex, -1, "up from the list reaches the switch")
  state.moveCursor(0, 1)
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, 0, "left and right do nothing on a list row")
}
{
  const state = panel({viewState: "nearby", devices: [], backendReady: false, selectedIndex: -1})
  state.moveCursor(-1, 0)
  assert.equal(state.selectedIndex, -1, "without a ready receiver Rescan is not drawn, so the cursor stays on the switch")
  state.selectedIndex = -2
  state.activateCursor()
  assert.deepEqual(callNames(state), [], "a cursor left on a hidden Rescan must not act")
}

// The folder is chosen with Omarchy's chooser in directory mode, and only a
// folder that was actually picked reaches the engine.
assert.match(source, /id: downloadDirPicker[\s\S]*?command: \["omarchy-file-select","--title",strings\.t\("chooser.saveTo"\),"--directory"\]/,
  "the folder must be chosen with omarchy-file-select in directory mode")
assert.match(source, /id: downloadDirPicker[\s\S]*?if \(code === 0 && path !== "" && root\.engine\) root\.engine\.setDownloadDir\(path\)/,
  "a cancelled chooser must leave the folder as it is")
assert.match(source, /text:strings\.t\("folder\.saveToLabel"\)[^\n]*root\.selectedIndex===root\.saveToIndex[^\n]*root\.noteHover\(v,root\.saveToIndex\)[^\n]*onClicked:root\.chooseDownloadDir\(\)\n\s*Text \{[^\n]*text:Model\.folderName\(root\.saveDirectory\)/,
  "the folder row shows where the helper really saves and joins keyboard and hover navigation")
assert.match(source, /text:strings\.t\("action\.pinLabel"\)[^\n]*root\.selectedIndex===root\.incomingPinIndex[^\n]*root\.noteHover\(v,root\.incomingPinIndex\)[^\n]*onClicked:root\.openIncomingPinSettings\(\)\n\s*Text \{[^\n]*root\.incomingPinEnabled \? strings\.t\("action\.pinStateOn"\) : strings\.t\("action\.pinStateOff"\)/,
  "the PIN row states whether a PIN is required at its far end")
{
  const state = panel({viewState: "nearby", backendReady: false, selectedIndex: 2})
  state.activateCursor()
  assert.equal(state.downloadDirPicker.running, false,
    "the folder row is hidden with the other settings, so its index must not act while the receiver is not ready")
}

// A chosen folder adds the way back to Downloads under the folder row, and
// keeps it in the panel when that folder stops the receiver from starting,
// which hides the folder row with the rest of the actions.
{
  const state = panel({viewState: "nearby", devices: [{alias: "A"}], backendReady: true, downloadDir: "/data/in", selectedIndex: 1})
  assert.equal(state.saveToIndex, 1)
  assert.equal(state.useDownloadsIndex, 2)
  assert.equal(state.incomingPinIndex, 3, "the PIN row moves down to make room for Use Downloads")
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 2, "Use Downloads follows the folder row")
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "useDownloads")
  assert.equal(state.downloadDirPicker.running, false)
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 3, "the PIN row comes after Use Downloads")
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 3, "and is the last stop when no update is offered")
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "openIncomingPinSettings")
}
{
  const state = panel({viewState: "nearby", devices: [], backendReady: false, downloadDir: "/run/media/someone/Stick/in", selectedIndex: -1})
  assert.equal(state.useDownloadsIndex, 0)
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 0, "with the receiver down the row is reachable right under the switch")
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 0)
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "useDownloads",
    "a folder that keeps the receiver from starting must be removable from the panel")
}
{
  assert.equal(panel({viewState: "nearby", backendReady: true}).useDownloadsIndex, -1,
    "with no folder chosen there is nothing to go back from")
  assert.equal(panel({viewState: "nearby", receiverEnabled: false, backendReady: false, downloadDir: "/data/in"}).useDownloadsIndex, -1)
  const blocked = panel({viewState: "nearby", backendReady: false, helperUpdateOffered: true, downloadDir: "/data/in"})
  assert.equal(blocked.useDownloadsIndex, -1, "an unusable helper owns the view, and the folder is not what stopped it")
  assert.equal(blocked.helperUpdateIndex, 0)
  const updating = panel({viewState: "nearby", devices: [{alias: "A"}], backendReady: true, helperUpdateOffered: true, downloadDir: "/data/in"})
  assert.equal(updating.useDownloadsIndex, 2)
  assert.equal(updating.incomingPinIndex, 3)
  assert.equal(updating.helperUpdateIndex, 4, "the update row must not share an index with the settings")
}
assert.match(source, /Button \{ visible:root\.useDownloadsIndex>=0;[^\n]*text:strings\.t\("folder.useDownloads"\)[^\n]*root\.selectedIndex===root\.useDownloadsIndex[^\n]*root\.noteHover\(v,root\.useDownloadsIndex\)[^\n]*onClicked:root\.useDownloads\(\)/,
  "Use Downloads is drawn where the keyboard index says it is")

// An unusable helper hides the settings, so the update button takes the
// index the folder row would have had. Keyboard users have to be able to reach it:
// without it the only stop below the receiver switch is nothing at all.
{
  const state = panel({
    viewState: "nearby", devices: [], backendReady: false, helperUpdateOffered: true, selectedIndex: -1,
  })
  assert.equal(state.helperUpdateIndex, 0)
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 0, "the cursor must reach the update button with no devices listed")
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "startHelperUpdate",
    "the keyboard must trigger the same update the button does")
  state.moveCursor(0, 3)
  assert.equal(state.selectedIndex, 0, "the update button is the last stop in the Nearby view")
}

// Usable but behind: the settings are still drawn, so the update button lands
// after them rather than on top of one.
{
  const state = panel({
    viewState: "nearby", devices: [{alias: "A"}], backendReady: true, helperUpdateOffered: true, selectedIndex: -2,
  })
  assert.equal(state.helperUpdateIndex, 3)
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "forceFullDiscovery",
    "an offered update must not displace rescan while the helper still works")
  state.selectedIndex = 2
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "openIncomingPinSettings")
  state.selectedIndex = 3
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "startHelperUpdate")
  assert.equal(state.downloadDirPicker.running, false,
    "the update button must not share an index with the settings above it")
}

// Leaving a button must put the highlight out, and moving between two must
// leave exactly one lit whichever order the enter and leave arrive in.
{
  const state = panel({viewState: "nearby", devices: [{alias: "A"}, {alias: "B"}], selectedIndex: -1})
  state.noteHover(true, 0)
  assert.equal(state.cursorActive, true)
  assert.equal(state.selectedIndex, 0)

  state.noteHover(false, 0)
  assert.equal(state.cursorActive, false, "the pointer left, so nothing may still look hovered")
  assert.equal(state.selectedIndex, 0, "the index survives so an arrow key resumes from here")

  // leave-then-enter
  state.noteHover(true, 0)
  state.noteHover(false, 0)
  state.noteHover(true, 1)
  assert.equal(state.cursorActive, true)
  assert.equal(state.selectedIndex, 1)

  // enter-then-leave: the stale leave must not put out the button the pointer
  // is now on.
  state.noteHover(true, 0)
  state.noteHover(true, 1)
  state.noteHover(false, 0)
  assert.equal(state.cursorActive, true, "a late leave from the previous button must not clear the new one")
  assert.equal(state.selectedIndex, 1)

  assert.equal(state.engine.calls.length, 0, "hovering is local to one monitor")
}

// A released cursor comes back on the first arrow key, from where the mouse
// left it rather than from the top of the list.
{
  const state = panel({viewState: "nearby", devices: [{alias: "A"}, {alias: "B"}], selectedIndex: 0})
  state.noteHover(true, 1)
  state.noteHover(false, 1)
  assert.equal(state.cursorActive, false)
  state.moveCursor(0, 1)
  assert.equal(state.cursorActive, true)
  assert.equal(state.selectedIndex, 2, "the keyboard resumes from the button the pointer last touched")
}

// No update offered: the Nearby view keeps the row order it had.
{
  const state = panel({viewState: "nearby", devices: [{alias: "A"}], selectedIndex: 0})
  assert.equal(state.helperUpdateIndex, -1)
  state.moveCursor(0, 9)
  assert.equal(state.selectedIndex, 2, "the cursor stops on the PIN row, the last one without an update")
}

{
  const state = panel({viewState: "incoming", selectedIndex: 1})
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "acceptIncoming")
  state.selectedIndex = 0
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "declineIncoming")
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, 1, "left and right must navigate a two-button action row")
}

{
  const state = panel({viewState: "sending"})
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "cancelOutgoing")
}

{
  const state = panel({viewState: "success"})
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "finishTerminal",
    "keyboard Done must reach the engine the same way the visual button does")
}

// A received file puts Copy beside Done, under the row that shows it in its
// folder. All three have to be reachable from the keyboard, and neither
// copying nor showing may dismiss the result the user is looking at.
{
  const file = "/home/someone/Downloads/photo.jpg"
  const state = panel({viewState: "success", receivedFile: file, receivedShowPath: file, selectedIndex: 1, copyNote: "stale"})
  state.activateCursor()
  assert.equal(state.fileCopier.path, file)
  assert.equal(state.fileCopier.running, true, "Enter on Copy must start the copy")
  assert.equal(state.copyNote, "Copying…", "a new copy must replace the previous outcome: converting a large picture takes seconds")
  assert.equal(callNames(state).includes("finishTerminal"), false, "copying must leave the result open")

  state.fileCopier.path = ""
  state.activateCursor()
  assert.equal(state.fileCopier.path, "", "a second press while the copy runs must not start another")

  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, 2)
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, 2, "Done is the last stop")
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 2, "down stays on the buttons")
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "finishTerminal")
  state.moveCursor(-1, 0)
  assert.equal(state.selectedIndex, 1, "left goes back to Copy")
  state.moveCursor(-1, 0)
  assert.equal(state.selectedIndex, 1, "left and right stay on the buttons")
  state.moveCursor(0, -1)
  assert.equal(state.selectedIndex, 0, "up reaches the folder row")
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "showReceivedInFolder")
  assert.equal(callNames(state).filter(name => name === "finishTerminal").length, 1, "showing must leave the result open")
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 1, "down from the row lands on the first button")

  // The cursor is hidden when the popup opens; the first arrow shows it on a stop.
  state.selectedIndex = -1
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 1)
}
{
  // Several files: the row and Done alone.
  const state = panel({viewState: "success", receivedFile: "", receivedShowPath: "/home/someone/Downloads/Trip", selectedIndex: 1})
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, 1, "Done is the only button")
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "finishTerminal")
  state.moveCursor(0, -1)
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "showReceivedInFolder")
}
{
  const state = panel({viewState: "success", receivedFile: "", selectedIndex: 0})
  state.copyReceivedFile()
  assert.equal(state.fileCopier.running, false, "with no received file there is nothing to copy")
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "finishTerminal", "a sent result keeps its single Done")
  assert.equal(callNames(state).includes("showReceivedInFolder"), false, "a sent result has nothing to show")
}
{
  // A result that is gone, or an error, offers no row even if a path lingers.
  const state = panel({viewState: "error", receivedShowPath: "/home/someone/Downloads/photo.jpg", selectedIndex: 0})
  assert.equal(state.receivedShowable, false)
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "finishTerminal")
}
assert.match(source, /command: \[\(root\.engine \? root\.engine\.pluginDir : ""\) \+ "\/bin\/nearby-copy-file", fileCopier\.path\]/,
  "the received path must reach the copy script as one argument, never through a shell")
assert.match(source, /source:root\.receivedPreview!=="" \? Model\.fileUrl\(root\.receivedPreview\) : ""/,
  "only the preview the engine prepared from a file identified as a picture may reach the image decoder")
assert.match(source, /readonly property string receivedPreview: engine \? engine\.receivedPreview : ""/,
  "the preview, direct or converted, is chosen by the engine")
assert.match(source, /Image \{[\s\S]*?sourceSize\.width:[\s\S]*?asynchronous:true; cache:false/,
  "the preview must be decoded off the UI thread at a bounded size")
assert.match(source, /readonly property bool receivedIsImage: engine \? Model\.previewableImage\(engine\.receivedFileType\) : false/,
  "what counts as a picture is decided by the engine's probe of the bytes")
assert.match(source, /Button \{ visible:root\.receivedFile===""; text:strings\.t\("action.done"\)/,
  "the plain Done must give way to the Copy and Done pair, not sit under it")

{
  const state = panel({viewState: "text", selectedIndex: 1})
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "finishText",
    "received text must have an exit independent of wl-copy completion")
}

{
  const state = panel({viewState: "nearby", devices: [{alias: "A"}, {alias: "B"}], selectedIndex: 0})
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 1)
  state.moveCursor(0, 5)
  assert.equal(state.selectedIndex, 3, "the cursor stops on the PIN row, the last setting")
  state.moveCursor(0, -9)
  assert.equal(state.selectedIndex, -1, "the cursor stops on the receiver switch above the list")
  state.selectedIndex = 2
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, 2, "the settings are one per row, so left and right stay put")
  assert.equal(state.engine.calls.length, 0, "moving a cursor is local to one monitor")
}

{
  const state = panel({viewState: "target"})
  state.goBack()
  assert.equal(callNames(state).at(-1), "clearTarget")
  const pin = panel({viewState: "pin"})
  pin.goBack()
  assert.equal(callNames(pin).at(-1), "cancelPin")
  const incomingPin = panel({viewState: "incoming_pin_settings"})
  incomingPin.goBack()
  assert.equal(callNames(incomingPin).at(-1), "cancelIncomingPinSettings")
  const nearby = panel({viewState: "nearby"})
  nearby.goBack()
  assert.equal(nearby.closes.length, 1, "back from the root view closes this monitor's popup")
  assert.equal(nearby.engine.calls.length, 0)
}

{
  const state = panel({viewState: "incoming_pin_edit"})
  state.incomingPinInput.text = "Abc-_.~09"
  state.submitIncomingPin()
  assert.deepEqual(state.engine.calls.at(-1), ["submitIncomingPin", "Abc-_.~09"])
}

{
  const disabled = panel({viewState: "incoming_pin_settings", incomingPinEnabled: false, selectedIndex: 0})
  disabled.activateCursor()
  assert.equal(callNames(disabled).at(-1), "beginIncomingPinEdit")
  const enabled = panel({viewState: "incoming_pin_settings", incomingPinEnabled: true, selectedIndex: 1})
  enabled.activateCursor()
  assert.equal(callNames(enabled).at(-1), "requestDisableIncomingPin")
  enabled.selectedIndex = 0
  enabled.moveCursor(1, 0)
  assert.equal(enabled.selectedIndex, 1,
    "left and right must navigate the Change/Disable row")
  enabled.selectedIndex = 2
  enabled.activateCursor()
  assert.equal(callNames(enabled).at(-1), "cancelIncomingPinSettings",
    "enabled PIN settings must expose Back to keyboard users too")
  const disabledBack = panel({viewState: "incoming_pin_settings", incomingPinEnabled: false, selectedIndex: 1})
  disabledBack.activateCursor()
  assert.equal(callNames(disabledBack).at(-1), "cancelIncomingPinSettings",
    "disabled PIN settings must expose Back to keyboard users too")
  const confirmation = panel({viewState: "incoming_pin_disable", selectedIndex: 1})
  confirmation.activateCursor()
  assert.equal(callNames(confirmation).at(-1), "confirmDisableIncomingPin")
}

{
  const state = panel({viewState: "target", selectedIndex: 3})
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "clearTarget",
    "device actions must expose Back to keyboard users too")
  state.selectedIndex = 0
  state.moveCursor(0, 9)
  assert.equal(state.selectedIndex, 3, "device action cursor must stop on Back")
}

{
  const state = panel()
  state.pinInput.text = "123456"
  state.retryWithPin()
  assert.deepEqual(state.engine.calls.at(-1), ["retryWithPin", "123456"],
    "the PIN is read from this monitor's field and handed to the shared engine")
}

{
  const state = panel()
  state.pinInput.text = "outgoing-secret"
  state.incomingPinInput.text = "incoming-secret"
  state.clearSecretInputs()
  assert.equal(state.pinInput.text, "")
  assert.equal(state.incomingPinInput.text, "")
}

{
  const state = panel({selectedDevice: null})
  state.selectFiles()
  state.selectFolder()
  state.sendClipboard()
  assert.equal(state.picker.running, false, "no chooser without a target device")
  assert.equal(state.folderPicker.running, false, "no folder chooser without a target device")
  assert.equal(state.clipboard.running, false, "no clipboard read without a target device")
  assert.equal(state.clipboardImage.running, false, "no clipboard read without a target device")
  const ready = panel()
  ready.selectFiles()
  assert.equal(ready.picker.running, true)
  ready.selectFolder()
  assert.equal(ready.folderPicker.running, true)
  ready.sendClipboard()
  assert.equal(ready.clipboardImage.running, true, "the clipboard is first checked for a picture")
  assert.equal(ready.clipboard.running, false, "text is read only when there is no picture to send")
  ready.clipboardImage.launched = true
  ready.sendClipboard()
  assert.equal(ready.clipboardImage.launched, true, "a clipboard read already running must not be restarted")
}

// Send clipboard sends a picture as a file when the clipboard holds one and no
// text, and otherwise reads text exactly as before. Evaluate the real exit
// handler for each answer of the picture script.
{
  const reader = source.slice(source.indexOf("id: clipboardImage"), source.indexOf("id: clipboard\n"))
  assert.match(reader, /command: \[\(root\.engine \? root\.engine\.pluginDir : ""\) \+ "\/bin\/nearby-clipboard-image"\]/)
  const exitBody = reader.match(/onExited: function\(code\) \{([\s\S]*?)\n    \}/)[1]
  const run = (code, text, selectedDevice = {fingerprint: "phone"}) => {
    const calls = []
    const root = {
      selectedDevice, viewState: "target",
      beginOutgoing: pending => calls.push(["beginOutgoing", pending]),
      failWith: message => calls.push(["failWith", message]),
    }
    const clipboard = {launched: true, running: false}
    vm.runInNewContext(`(function(){${exitBody}})()`, {strings, root, clipboard, clipboardImage: {destination: selectedDevice || {fingerprint:"old"}}, clipboardImageOutput: {text}, code})
    return {calls, clipboard}
  }
  let result = run(0, "/run/user/1000/omarchy-nearby/clipboard/clipboard-20261028-153012.png\n")
  assert.deepEqual(JSON.parse(JSON.stringify(result.calls)), [["beginOutgoing", {kind: "files", device: {fingerprint: "phone"},
    paths: ["/run/user/1000/omarchy-nearby/clipboard/clipboard-20261028-153012.png"]}]],
    "a saved picture goes out through the ordinary file transfer")
  result = run(3, "")
  assert.deepEqual(result.calls, [], "no picture is not an error")
  assert.equal(result.clipboard.running, true, "no picture falls back to reading text")
  assert.equal(result.clipboard.launched, false, "the text read is a fresh launch")
  result = run(1, "")
  assert.deepEqual(result.calls, [["failWith", "Could not read the picture on the clipboard"]])
  assert.equal(result.clipboard.running, false)
  result = run(0, "/run/user/1000/omarchy-nearby/clipboard/clipboard.png\n", null)
  assert.deepEqual(result.calls, [],
    "a picture saved after the target was cleared is not sent")
}

{
  const state = panel({picker: {running: true, launched: true}, folderPicker: {running: true, launched: true}})
  state.selectFiles()
  assert.equal(state.picker.launched, true, "a chooser already open must not be relaunched")
  state.selectFolder()
  assert.equal(state.folderPicker.launched, true, "a folder chooser already open must not be relaunched")
}

{
  // Discovery is engine state shared by every monitor, so a view registers and
  // releases its claim exactly once.
  const state = panel({opened: true, viewRegistered: false})
  state.syncOpenState()
  state.syncOpenState()
  assert.deepEqual(callNames(state), ["viewOpened"], "an open view claims discovery once")
  state.opened = false
  state.syncOpenState()
  assert.deepEqual(callNames(state), ["viewOpened", "viewClosed"])
}

{
  // The widget must not be the source of persisted settings. The bar injects
  // `settings` a tick after the widget is built (Bar.qml: onActiveItemChanged
  // -> Qt.callLater(injectProps)), so the first value a widget could report is
  // the default, not the persisted one -- which is how a persisted
  // receiverEnabled: false used to be replaced by the default on every start.
  assert.equal(source.includes("configure("), false,
    "the widget must not push settings into the engine; the engine reads shell.json")
  assert.equal(/onSettingsChanged/.test(source), false,
    "reacting to injected settings would reintroduce the widget as a config source")
}

{
  // A widget can outlive its engine across a plugin reload; it must degrade
  // rather than throw into the shell.
  const state = panel({engine: null, viewState: "target"})
  state.toggleReceiver()
  state.goBack()
  state.retryWithPin()
  state.failWith("boom")
  state.noteTextCopied()
  state.syncOpenState()
  assert.ok(true, "view actions without an engine must not throw")
}

{
  // Qt's default Text.AutoText renders a string as rich text when it looks
  // like markup, and rich text loads <img> sources. Peer aliases, file names
  // and helper messages reach these elements, so every text element must opt
  // out explicitly; a single binding that forgets it is enough to make the
  // desktop fetch a sender-chosen URL.
  const textElements = (qml) => {
    const found = []
    const opener = /(^|[^.\w])(Text|TextEdit|TextArea|Label)\s*\{/g
    let match
    while ((match = opener.exec(qml))) {
      const start = match.index + match[0].length
      let depth = 1, i = start, quote = null, direct = ""
      for (; i < qml.length && depth > 0; i++) {
        const c = qml[i]
        if (quote) { if (c === "\\") i++; else if (c === quote) quote = null }
        else if (c === '"' || c === "'") quote = c
        else if (c === "{") depth++
        else if (c === "}") depth--
        if (depth === 1 && c !== "}") direct += c
      }
      const line = qml.slice(0, match.index).split("\n").length
      found.push({type: match[2], line, direct})
    }
    return found
  }
  const fixture = textElements('Text { text: a; textFormat: Text.PlainText }\nText { text: "x {" + y; Rectangle { textFormat: Text.PlainText } }\nfoo: Text.Wrap')
  assert.deepEqual(fixture.map((e) => /textFormat\s*:\s*Text\.PlainText/.test(e.direct)), [true, false],
    "the text element scanner must only accept a format declared on the element itself")

  for (const file of ["Panel.qml", "Service.qml"]) {
    const qml = fs.readFileSync(require.resolve(`../${file}`), "utf8")
    for (const element of textElements(qml)) {
      assert.match(element.direct, /textFormat\s*:\s*Text\.PlainText/,
        `${file}:${element.line}: ${element.type} must declare textFormat: Text.PlainText`)
    }
  }
}

{
  // Since Qt 6.12 QtQuick exports its own Color singleton, which shadows the
  // palette imported from qs.Commons: an unqualified Color.foreground reads
  // undefined. Palette references must go through the qs.Commons alias.
  const unqualified = (qml) => [...qml.matchAll(/(^|[^.\w])Color\.\w+/gm)]
    .map((m) => qml.slice(0, m.index).split("\n").length)
  assert.deepEqual(unqualified("a: Color.foreground\nb: Commons.Color.urgent\nc: Qt.color"), [1],
    "the palette scanner must only flag unqualified Color references")

  for (const file of fs.readdirSync(require("node:path").join(__dirname, "..")).filter((f) => f.endsWith(".qml"))) {
    const qml = fs.readFileSync(require.resolve(`../${file}`), "utf8")
    for (const line of unqualified(qml)) {
      assert.fail(`${file}:${line}: use Commons.Color; QtQuick's Color singleton shadows the palette since Qt 6.12`)
    }
  }
}



// Evaluate the actual process callbacks so a stale result from file A cannot
// claim that file B was copied, or reappear after Done.
{
  const copier = source.slice(source.indexOf("id: fileCopier"), source.indexOf("id: clipboardWriter"))
  const exitBody = copier.match(/onExited: function\(code\) \{([^\n]+)\}/)[1]
  const stoppedBody = copier.match(/onRunningChanged: ([^\n]+)/)[1]
  for (const event of ["exit", "startup failure"]) {
    for (const current of [
      {viewState: "success", receivedFile: "/data/B.png"},
      {viewState: "nearby", receivedFile: "/data/A.png"},
      {viewState: "success", receivedFile: ""},
    ]) {
      const root = {...current, copyNote: ""}
      vm.runInNewContext(event === "exit" ? `(function(){${exitBody}})()` : stoppedBody,
        {strings, root, fileCopier: {path: "/data/A.png", launched: false}, running: false, code: 0})
      assert.equal(root.copyNote, "", "a stale copy callback must leave the current result alone")
    }
  }
  for (const code of [0, 1]) {
    const root = {viewState: "success", receivedFile: "/data/A.png", copyNote: "Copying…"}
    vm.runInNewContext(`(function(){${exitBody}})()`, {strings, root, fileCopier: {path: "/data/A.png"}, code})
    assert.equal(root.copyNote, code === 0 ? "Copied to clipboard" : "Could not copy this file")
  }
}

// The hero rotates through these while the empty device list below says
// "Finding devices…"; a phrase that matches it shows the same words twice.
{
  const english = require("../i18n/en.json")
  const phrases = source.match(/readonly property var nearbyPhrases: \[([\s\S]*?)\]/)
  assert.notEqual(phrases, null, "the rotating phrases must stay a literal list")
  const emptyList = source.match(/root\.discoveryActive \? strings\.t\("([^"]+)"\)/)
  assert.notEqual(emptyList, null, "the empty list must say discovery is running")
  const normalize = text => text.replace(/…$/, "").toLowerCase()
  const finding = english[emptyList[1]]
  for (const key of phrases[1].match(/"[^"]+"/g).map(value => JSON.parse(value)))
    assert.notEqual(normalize(english[key]), normalize(finding), `the hero must not repeat "${finding}"`)
}

// The settings share the device rows' left edge, so the icons line up in one
// column.
for (const label of ['text:strings.t("folder.saveToLabel")', 'text:strings.t("action.pinLabel")', 'text:strings.t("folder.useDownloads")']) {
  const line = source.split("\n").find(text => text.includes(label))
  assert.ok(line, `${label} must exist`)
  assert.match(line, /width:parent\.width; leftAlign:true;/, `${label} must be left-aligned like the device rows`)
}

// Devices are the panel's purpose and the rows after them tune the receiver.
// A rule, a section and the dimmed colour Back uses keep them from reading as
// one list; each setting's current value keeps the full foreground, as the
// shell's network panel shows its values.
assert.match(source, /PanelSeparator \{ visible:root\.receiverSettingsShown; width:parent\.width \}\s*PanelSectionHeader \{ visible:root\.receiverSettingsShown;/,
  "a rule must separate the devices from the receiver settings")
for (const label of ['text:strings.t("folder.saveToLabel")', 'text:strings.t("action.pinLabel")', 'text:strings.t("folder.useDownloads")']) {
  const line = source.split("\n").find(text => text.includes(label))
  assert.match(line, /foreground:root\.dim;/, `${label} must be dimmed below the devices`)
}
for (const value of ['text:Model.folderName(root.saveDirectory)', 'strings.t("action.pinStateOff")']) {
  const line = source.split("\n").find(text => text.includes(value))
  assert.ok(line, `${value} must exist`)
  assert.match(line, /color:root\.foreground;/, `${value} must keep the full foreground`)
}
assert.match(source, /iconText:Model\.iconFor\(modelData\.deviceType\); text:modelData\.alias; foreground:root\.foreground;/,
  "devices keep the full foreground")


// The result chooses a sentence from transfer direction, never an English
// status comparison. Evaluate the binding actually shipped in the panel.
{
  const expression = source.match(/text:(root\.transferPeer!==""[^;]+)/)[1]
  const spanish = require('../i18n/es-MX.json')
  const translated = {...strings,t:(key,args) => spanish[key].replace('%1',args[0])}
  for (const outgoing of [true,false]) {
    const result = vm.runInNewContext(`(${expression})`, {strings:translated,root:{engine:{transferWasOutgoing:outgoing},statusText:'Enviado',transferPeer:'Teléfono'}})
    assert.equal(result,outgoing ? 'a Teléfono' : 'de Teléfono')
  }
}

// Horizontal navigation follows the mirrored row; vertical order stays intact.
{
  const state = panel({viewState:'incoming',selectedIndex:0,strings:{...strings,rightToLeft:true}})
  state.moveCursor(-1,0)
  assert.equal(state.selectedIndex,1)
  state.moveCursor(1,0)
  assert.equal(state.selectedIndex,0)
  state.moveCursor(0,1)
  assert.equal(state.selectedIndex,1)
}

// Speed and time left sit under the percentage while a transfer runs, as plain
// text, and only once the engine has something to say.
assert.match(source, /readonly property string progressDetail: engine \? engine\.progressDetail : ""/,
  "the speed line is computed once by the engine, not per monitor")
assert.match(source, /Text \{ visible:root\.progressDetail!==""; textFormat:Text\.PlainText; text:root\.progressDetail;/,
  "the speed line must be plain text and hidden while there is no estimate")

// A text request shows its message, as plain text and bounded, in place of the
// item name and size; any other request keeps the summary line.
assert.match(source, /Text \{ visible:root\.incomingMessage===""; width:parent\.width; textFormat:Text\.PlainText; text:root\.incoming \? Model\.incomingSummary/,
  "a file request keeps its summary and size")
assert.match(source, /Text \{ visible:root\.incomingMessage!==""; width:parent\.width; textFormat:Text\.PlainText; text:root\.incomingMessage; wrapMode:Text\.Wrap; maximumLineCount:4; elide:Text\.ElideRight;/,
  "a message must be shown as plain text, at most four lines")
assert.match(source, /readonly property string incomingMessage: root\.incoming \? Model\.incomingMessage\(root\.incoming\.files\) : ""/)

// The panel takes the keyboard when it opens, with the cursor hidden on the
// receiver switch, or on Accept when a request arrives. Enter or Space typed
// into another window at that moment must not turn Nearby off or accept a
// transfer: like Omarchy's own panels, keys activate only a visible cursor.
{
  const handler = source.match(/onActivateRequested: ([^\n]+)/)[1]
  for (const [cursorActive, expected] of [[false, 0], [true, 1]]) {
    let activations = 0
    vm.runInNewContext(handler, {root: {cursorActive, activateCursor: () => { activations++ }}})
    assert.equal(activations, expected,
      cursorActive ? "a visible cursor is activated by Enter or Space" : "a hidden cursor must not be activated")
  }
}

// A receive offers Cancel once its session is known, and the keyboard reaches
// it the way it reaches Cancel while sending.
{
  const state = panel({viewState: "receiving", cursorActive: true})
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "cancelIncoming")
}
assert.match(source, /Button \{ visible:root\.viewState==="receiving"&&root\.incomingCancellable; text:strings\.t\("action\.cancel"\)[^\n]*onClicked:root\.cancelIncoming\(\) \}/,
  "Cancel appears only while there is a session to cancel")
assert.match(source, /readonly property bool incomingCancellable: engine \? engine\.activeIncomingSession !== "" : false/)

assert.match(source, /iconText:"󰉋"; text:Model\.plainName\(root\.receivedShowPath\.slice\(root\.receivedShowPath\.lastIndexOf\("\/"\)\+1\)\)/,
  "a received name read from its path must not be able to reorder itself on screen")
assert.match(source, /Button \{ visible:root\.receivedShowable; width:parent\.width; leftAlign:true; bordered:false;/,
  "the folder row is a borderless row like Save to, not another bordered button")
assert.doesNotMatch(source, /Text \{ visible:root\.receivedFile!==""; width:parent\.width; textFormat:Text\.PlainText; text:Model\.plainName/,
  "the row replaces the file name the result showed, so the name is not shown twice")

// Received text that is one link puts an Open row above Copy and Done, reached
// with Up like the folder row. Other text keeps its two buttons.
{
  const state = panel({viewState: "text", incomingText: "https://omarchy.org/manual", selectedIndex: -1})
  assert.equal(state.receivedLink.host, "omarchy.org")
  state.moveCursor(0, 1)
  assert.equal(state.selectedIndex, 1, "the first arrow lands on Copy")
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, 2)
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "finishText")
  state.moveCursor(0, -1)
  assert.equal(state.selectedIndex, 0, "up reaches the Open row")
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "openReceivedLink")
  assert.equal(callNames(state).filter(name => name === "finishText").length, 1, "opening leaves the text on screen")
  state.moveCursor(0, 1)
  state.activateCursor()
  assert.equal(state.clipboardWriter.running, true, "Copy still copies the text")
}
{
  const state = panel({viewState: "text", incomingText: "Dinner at 8? https://example.com", selectedIndex: 0})
  assert.equal(state.receivedLink, null)
  state.moveCursor(1, 0)
  assert.equal(state.selectedIndex, 1, "plain text keeps Copy and Done as its only stops")
  state.activateCursor()
  assert.equal(callNames(state).at(-1), "finishText")
  assert.equal(callNames(state).includes("openReceivedLink"), false)
}
assert.match(source, /iconText:"󰖟"; text:root\.receivedLink \? strings\.t\("action\.openLink", \[root\.receivedLink\.host\]\)/,
  "the row names the host the link opens")

// A chooser returning after another monitor changed the selected device
// must never redirect the original user's selection.
for (const name of ["picker", "folderPicker", "clipboardImage", "clipboard"]) {
  const block = source.slice(source.indexOf("id: "+name+"\n"))
  const body = block.match(/onExited: function\(code\) \{([\s\S]*?)\n    \}/)[1]
  const calls = []
  const root = {viewState:"target", selectedDevice:{fingerprint:"new"},
    beginOutgoing: item => calls.push(item), failWith: message => calls.push(message)}
  const context = {root,code:0,strings,[name]:{destination:{fingerprint:"old"}},[name+"Output"]:{text:"/tmp/item"}}
  vm.runInNewContext("(function(){"+body+"})()",context)
  assert.equal(calls.length,0,name+" ignores a stale result")
  context[name].destination = root.selectedDevice
  vm.runInNewContext("(function(){"+body+"})()",context)
  assert.equal(calls[0].device,root.selectedDevice)
}

console.log("panel state tests passed")
