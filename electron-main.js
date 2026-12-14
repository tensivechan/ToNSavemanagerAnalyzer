const { app, BrowserWindow, screen } = require("electron");
const { ipcMain } = require("electron");
const { dialog } = require("electron");
const log = require("electron-log");
const fs = require("node:fs");
const dgram = require("node:dgram");
const os = require("node:os");
const path = require("path");
const { pathToFileURL } = require("node:url");
const TonRounds = require("./scripts/round-classifier.js");

log.transports.file.level = "info";

let autoUpdater = null;
let mainWindow = null;
let achievementsWindow = null;
let logMonitorWindow = null;
let settingsWindow = null;
let roundOverlayWindow = null;
let roundOverlayBounds = null;
let roundOverlayVisibleRequested = false;
let roundOverlayTopmostTimer = null;
let oscSocket = null;
let debugLogPollTimer = null;
let activeLogFile = "";
let activeLogOffset = 0;
let activeLogRemainder = "";
let manualMonitorLogFile = "";
let liveRoundHistory = [];
let liveRoundSequence = 0;
let monitorRawLines = [];
let monitorRosterCache = {
  path: "",
  size: -1,
  mtimeMs: -1,
  instanceRoster: [],
  instanceAliveRoster: [],
  instanceRosterLastEvent: ""
};
const updateState = {
  status: "idle",
  currentVersion: "",
  latestVersion: "",
  downloadedVersion: "",
  percent: 0,
  info: null,
  error: ""
};
updateState.currentVersion = app.getVersion();
const oscLiveState = {
  roundPhase: "waiting",
  startedAt: 0,
  specialRoundName: "",
  terrorDataSource: "",
  note: "",
  roundType: null,
  roundTypeLabel: "",
  mapId: null,
  mapName: "",
  playerCount: null,
  terrorCount: null,
  terrorIds: [],
  terrorData: [],
  result: null,
  heldItem: null,
  instanceRoster: [],
  instanceAliveRoster: [],
  instanceRosterLastEvent: "",
  lastAddress: "",
  lastMessageAt: 0,
  raw: {}
};
try {
  ({ autoUpdater } = require("electron-updater"));
  autoUpdater.logger = log;
  autoUpdater.autoDownload = true;
} catch (error) {
  log.warn("electron-updater is unavailable; auto update is disabled", error);
}

const iconPath = app.isPackaged
  ? path.join(process.resourcesPath, "app-icon.ico")
  : path.join(__dirname, "assets", "app-icon.ico");
function resolveAssetPath(fileName) {
  const normalized = String(fileName || "").trim();
  if (!normalized) return "";
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "app.asar.unpacked", "assets", normalized);
  }
  return path.join(__dirname, "assets", normalized);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 980,
    minWidth: 1100,
    minHeight: 760,
    backgroundColor: "#f6f4ef",
    title: "ToNSavemanagerAnalyzer",
    icon: iconPath,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, "preload.js")
    }
  });

  mainWindow.loadFile(path.join(__dirname, "outputs", "ton-save-analyzer.html"));
  mainWindow.on("closed", () => {
    mainWindow = null;
    roundOverlayVisibleRequested = false;
    if (roundOverlayWindow && !roundOverlayWindow.isDestroyed()) roundOverlayWindow.close();
  });
  return mainWindow;
}

function broadcastOscMessage(message) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("osc:message", message);
    }
  }
}

function broadcastLogMessage(message) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("log:message", message);
    }
  }
}

function broadcastLogRawLine(message) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("log:raw-line", message);
    }
  }
}

function broadcastUpdateMessage(message) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("update:message", message);
    }
  }
}

function snapshotUpdateState() {
  return {
    ...updateState
  };
}

function setUpdateState(partial = {}) {
  Object.assign(updateState, partial);
  broadcastUpdateMessage({
    state: snapshotUpdateState(),
    receivedAt: Date.now()
  });
}

function getVrcLogDirectory() {
  return path.join(os.homedir(), "AppData", "LocalLow", "VRChat", "VRChat");
}

function isOutputLogFile(name) {
  return /^output_log_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.txt$/i.test(String(name || ""));
}

function parseOutputLogStamp(name) {
  const match = String(name || "").match(/^output_log_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.txt$/i);
  if (!match) return Number.NEGATIVE_INFINITY;
  const [, year, month, day, hour, minute, second] = match;
  const stamp = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  );
  return Number.isFinite(stamp) ? stamp : Number.NEGATIVE_INFINITY;
}

async function findLatestLogFile() {
  const dir = getVrcLogDirectory();
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    let latest = null;
    for (const entry of entries) {
      if (!entry.isFile() || !isOutputLogFile(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const stat = await fs.promises.stat(fullPath);
      const fileStamp = parseOutputLogStamp(entry.name);
      if (
        !latest ||
        fileStamp > latest.fileStamp ||
        (fileStamp === latest.fileStamp && (stat.mtimeMs > latest.mtimeMs || (stat.mtimeMs === latest.mtimeMs && stat.size > latest.size)))
      ) {
        latest = {
          path: fullPath,
          fileStamp,
          mtimeMs: stat.mtimeMs,
          size: stat.size
        };
      }
    }
    return latest;
  } catch (error) {
    log.warn("Failed to inspect VRChat log directory", error);
    return null;
  }
}

async function validateMonitorLogFile(filePath) {
  const normalized = String(filePath || "").trim();
  if (!normalized) return "";
  try {
    const stat = await fs.promises.stat(normalized);
    return stat.isFile() ? normalized : "";
  } catch {
    return "";
  }
}

async function resolveMonitoredLogFile() {
  if (manualMonitorLogFile) {
    const manual = await validateMonitorLogFile(manualMonitorLogFile);
    if (manual) {
      return { path: manual, mode: "manual" };
    }
    manualMonitorLogFile = "";
  }

  const latest = await findLatestLogFile();
  if (latest && latest.path) {
    return { path: latest.path, mode: "auto" };
  }

  return null;
}

function parseLogJsonCandidate(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const candidate = text.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

function parseLogTerrorData(value) {
  if (Array.isArray(value)) {
    return value.map(item => {
      if (item && typeof item === "object") {
        return {
          ...item,
          i: item.i !== undefined ? Number(item.i) : item.id !== undefined ? Number(item.id) : null
        };
      }
      const number = Number(item);
      return Number.isFinite(number) ? { i: number } : null;
    }).filter(Boolean);
  }

  if (typeof value === "string" && value.trim()) {
    try {
      const json = JSON.parse(value);
      if (Array.isArray(json)) return parseLogTerrorData(json);
    } catch { /* plain ID list */ }
    return value
      .split(/[\s,;|]+/)
      .map(item => Number(item))
      .filter(Number.isFinite)
      .map(i => ({ i }));
  }

  return [];
}

function parseLogLine(line) {
  const text = normalizeLogMessage(line);
  if (!text) return null;
  const update = {};

  const roundUpdate = TonRounds.parseLogLine(text);
  if (roundUpdate) return roundUpdate;

  let itemMatch = text.match(/^\[Behaviour\]\s+Pickup object:\s*'([^']+)'\s+equipped\s*=\s*True\b/i);
  if (itemMatch) return { heldItem: itemMatch[1].trim() || null };
  itemMatch = text.match(/^\[Behaviour\]\s+Drop object:\s*'([^',]+)(?:,\s*was equipped\s*=\s*True)?'/i);
  if (itemMatch) return { heldItem: null };

  const roster = parseInstanceRosterLine(text);
  if (roster) {
    if (roster.add) update.instanceRosterAdd = roster.add;
    if (roster.remove) update.instanceRosterRemove = roster.remove;
    if (roster.dead) update.instanceAliveRosterRemove = roster.dead;
    update.instanceRosterLastEvent = roster.raw;
  }

  const json = parseLogJsonCandidate(text);
  if (json && typeof json === "object") {
    if (json.Note !== undefined || json.note !== undefined) update.note = json.note ?? json.Note;
    if (json.RResult !== undefined || json.result !== undefined) update.result = json.result ?? json.RResult;
    if (json.roundTypeLabel !== undefined || json.RType !== undefined) update.roundTypeLabel = json.roundTypeLabel ?? json.RType;
    if (json.specialRoundName !== undefined) update.specialRoundName = json.specialRoundName;
    if (json.RT !== undefined || json.roundType !== undefined || json.rt !== undefined) update.roundType = json.roundType ?? json.RT ?? json.rt;
    if (json.MapID !== undefined || json.mapId !== undefined || json.mapID !== undefined) update.mapId = json.mapId ?? json.MapID ?? json.mapID;
    if (json.pc !== undefined || json.playerCount !== undefined) update.playerCount = json.playerCount ?? json.pc;
    if (json.TD !== undefined || json.terrorData !== undefined || json.terrorIds !== undefined) {
      update.terrorData = parseLogTerrorData(json.terrorData ?? json.TD ?? json.terrorIds);
      update.terrorCount = update.terrorData.length;
    }
  }

  const patterns = [
    { key: "note", re: /^(Terror Name|Note|Name)\s*[:=]\s*(.+)$/i },
    { key: "roundType", re: /\b(?:RoundType|RT)\s*[:=]\s*(-?\d+)\b/i },
    { key: "mapId", re: /\b(?:MapID|MapId|mapid)\s*[:=]\s*(-?\d+)\b/i },
    { key: "playerCount", re: /\b(?:Player Count|PlayerCount|pc)\s*[:=]\s*(\d+)\b/i },
    { key: "terrorCount", re: /\b(?:TerrorCount|TDCount|TD)\s*[:=]\s*(\d+)\b/i },
    { key: "terrorData", re: /\b(?:TerrorIDs|TerrorIds|TD|terrorIds)\s*[:=]\s*(.+)$/i }
  ];

  for (const { key, re } of patterns) {
    const match = text.match(re);
    if (!match) continue;
    const value = key === "note" ? match[2] : match[1];
    if (key === "terrorData") {
      const data = parseLogTerrorData(value);
      if (data.length) {
        update.terrorData = data;
        update.terrorCount = data.length;
      }
      continue;
    }
    update[key] = value;
  }

  return Object.keys(update).length ? update : null;
}

function normalizeLogMessage(line) {
  const text = String(line || "").trim();
  if (!text) return "";
  const prefixed = text.match(/^\d{4}\.\d{2}\.\d{2}\s+\d{2}:\d{2}:\d{2}\s+[A-Za-z]+\s+-\s*(.+)$/);
  if (prefixed) return prefixed[1].trim();
  return text;
}

function processLogChunk(chunk, state = {}) {
  const emit = state.emit !== false;
  activeLogRemainder += String(chunk || "");
  const lines = activeLogRemainder.split(/\r?\n/);
  activeLogRemainder = lines.pop() || "";
  let changed = false;

  for (const line of lines) {
    let lineChanged = false;
    const normalizedLine = normalizeLogMessage(line);
    const receivedAt = Date.now();
    const update = parseLogLine(normalizedLine);
    const didChange = update ? applyLiveOscRecord(update) : false;
    const rawEntry = {
      filePath: activeLogFile,
      line,
      normalizedLine,
      parsed: Boolean(update),
      receivedAt
    };
    monitorRawLines.push(rawEntry);
    if (monitorRawLines.length > 260) {
      monitorRawLines.splice(0, monitorRawLines.length - 260);
    }
    if (emit) {
      broadcastLogRawLine({
        ...rawEntry,
        state: snapshotOscState()
      });
    }
    if (!update) continue;
    if (update.finalize) {
      if (finalizeLiveRound()) {
        lineChanged = true;
      }
    }
    if (didChange || lineChanged) {
      changed = true;
      if (emit) {
        broadcastLogMessage({
          filePath: activeLogFile,
          line,
          update,
          state: snapshotOscState(),
          receivedAt: Date.now()
        });
      }
    }
  }

  return changed;
}

async function refreshDebugLogTail() {
  const resolved = await resolveMonitoredLogFile();
  if (!resolved || !resolved.path) return;

  let initialRead = false;
  if (resolved.path !== activeLogFile) {
    initialRead = true;
    activeLogFile = resolved.path;
    activeLogOffset = 0;
    activeLogRemainder = "";
    monitorRosterCache = {
      path: "",
      size: -1,
      mtimeMs: -1,
      instanceRoster: [],
      instanceAliveRoster: [],
      instanceRosterLastEvent: ""
    };
    applyLiveOscRecord({ reset: true });
    broadcastLogMessage({
      filePath: activeLogFile,
      line: "",
      update: { reset: true },
      state: snapshotOscState(),
      receivedAt: Date.now()
    });
    log.info(`Watching VRChat log (${resolved.mode}): ${activeLogFile}`);
  }

  const stat = await fs.promises.stat(activeLogFile).catch(() => null);
  if (!stat || !stat.isFile()) return;

  if (stat.size < activeLogOffset) {
    activeLogOffset = stat.size;
    activeLogRemainder = "";
    return;
  }

  if (stat.size === activeLogOffset) return;

  const length = stat.size - activeLogOffset;
  const handle = await fs.promises.open(activeLogFile, "r");
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, activeLogOffset);
    activeLogOffset = stat.size;
    processLogChunk(buffer.toString("utf8"), { emit: !initialRead });
    if (initialRead) {
      broadcastLogMessage({
        filePath: activeLogFile,
        line: "",
        update: { initialRead: true },
        state: snapshotOscState(),
        receivedAt: Date.now()
      });
    }
  } finally {
    await handle.close();
  }
}

function startDebugLogWatcher() {
  if (debugLogPollTimer) return;
  refreshDebugLogTail().catch(error => log.warn("Initial VRChat debug log scan failed", error));
  debugLogPollTimer = setInterval(() => {
    refreshDebugLogTail().catch(error => log.warn("VRChat debug log tail refresh failed", error));
  }, 1000);
  if (typeof debugLogPollTimer.unref === "function") {
    debugLogPollTimer.unref();
  }
}

function stopDebugLogWatcher() {
  if (debugLogPollTimer) {
    clearInterval(debugLogPollTimer);
    debugLogPollTimer = null;
  }
  activeLogFile = "";
  activeLogOffset = 0;
  activeLogRemainder = "";
  manualMonitorLogFile = "";
  liveRoundHistory = [];
  liveRoundSequence = 0;
  monitorRawLines = [];
  monitorRosterCache = {
    path: "",
    size: -1,
    mtimeMs: -1,
    instanceRoster: [],
    instanceAliveRoster: [],
    instanceRosterLastEvent: ""
  };
}

function coerceNumber(value) {
  return TonRounds.numberOrNull(value);
}

function normalizeText(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizePlayerName(name) {
  return String(name || "")
    .trim()
    .replace(/^[\s"'`「『\[\(\{【]+/, "")
    .replace(/[\s"'`」』\]\)\}】]+$/, "")
    .replace(/\s+/g, " ");
}

function parseInstanceRosterLine(text) {
  const line = String(text || "").trim();
  if (!line) return null;

  const joinComplete = line.match(/(?:\[Behaviour\]\s*)?OnPlayerJoinComplete\s+"(.+?)"/i);
  if (joinComplete) {
    const name = normalizePlayerName(joinComplete[1]);
    if (name) return { add: name, raw: line };
  }

  const leftComplete = line.match(/(?:\[Behaviour\]\s*)?OnPlayerLeft\s+"(.+?)"/i);
  if (leftComplete) {
    const name = normalizePlayerName(leftComplete[1]);
    if (name) return { remove: name, raw: line };
  }

  const killName = line.match(/^\[(?:DEATH|KILL|KILLED|KILLER)\]\s*(?:\[(.+?)\]|<(.+?)>|"(.+?)"|(.+?))(?:\s|$)/i);
  if (killName) {
    const name = normalizePlayerName(killName[1] || killName[2] || killName[3] || killName[4]);
    if (name) return { dead: name, raw: line };
  }

  const joined = line.match(/^(?:\[(?:INFO|DEBUG|Debug|Log|Warning|Error|Behaviour|Behavior)\]\s*)?(?:OnPlayerJoined|Player Joined|Joined(?: the instance)?|Player Entered(?: the instance)?|OnPlayerJoinComplete)\s*[:=]?\s*(.+)$/i);
  if (joined) {
    const name = normalizePlayerName(joined[1]);
    if (name) return { add: name, raw: line };
  }

  const left = line.match(/^(?:\[(?:INFO|DEBUG|Debug|Log|Warning|Error|Behaviour|Behavior)\]\s*)?(?:OnPlayerLeft|Player Left|Left(?: the instance)?|Player Exited(?: the instance)?)\s*[:=]?\s*(.+)$/i);
  if (left) {
    const name = normalizePlayerName(left[1]);
    if (name) return { remove: name, raw: line };
  }

  return null;
}

function createRosterSnapshot() {
  return {
    instanceRoster: [],
    instanceAliveRoster: [],
    instanceRosterLastEvent: ""
  };
}

function applyRosterSnapshotLine(snapshot, text) {
  const line = normalizeLogMessage(text);
  const roster = parseInstanceRosterLine(line);
  if (!roster) return snapshot;

  if (roster.add) {
    const name = normalizePlayerName(roster.add);
    if (name && !snapshot.instanceRoster.includes(name)) {
      snapshot.instanceRoster.push(name);
    }
    if (name && !snapshot.instanceAliveRoster.includes(name)) {
      snapshot.instanceAliveRoster.push(name);
    }
  }

  if (roster.remove) {
    const name = normalizePlayerName(roster.remove);
    if (name) {
      snapshot.instanceRoster = snapshot.instanceRoster.filter(player => player.toLowerCase() !== name.toLowerCase());
      snapshot.instanceAliveRoster = snapshot.instanceAliveRoster.filter(player => player.toLowerCase() !== name.toLowerCase());
    }
  }

  if (roster.dead) {
    const name = normalizePlayerName(roster.dead);
    if (name) {
      snapshot.instanceAliveRoster = snapshot.instanceAliveRoster.filter(player => player.toLowerCase() !== name.toLowerCase());
    }
  }

  snapshot.instanceRosterLastEvent = roster.raw || line;
  return snapshot;
}

function isTonWorldEntryLine(text) {
  const line = normalizeLogMessage(text);
  if (!line) return false;
  if (!/Terrors of Nowhere/i.test(line)) return false;
  return /(joined|entered|entering|loading|world|instance|portal)/i.test(line);
}

function rebuildRosterSnapshotWithoutSession(text) {
  const snapshot = createRosterSnapshot();
  const lines = String(text || "").split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    applyRosterSnapshotLine(snapshot, line);
  }
  return snapshot;
}

function rebuildRosterSnapshotFromText(text) {
  let snapshot = createRosterSnapshot();
  let sessionActive = false;
  let sawTonWorld = false;
  const lines = String(text || "").split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    if (isTonWorldEntryLine(line)) {
      sessionActive = true;
      sawTonWorld = true;
      snapshot = createRosterSnapshot();
      snapshot.instanceRosterLastEvent = normalizeLogMessage(line);
      continue;
    }
    if (!sessionActive) continue;
    applyRosterSnapshotLine(snapshot, line);
  }
  return sawTonWorld ? snapshot : rebuildRosterSnapshotWithoutSession(text);
}

async function getRosterSnapshotForPath(filePath, stat = null) {
  const normalizedPath = String(filePath || "").trim();
  if (!normalizedPath) {
    monitorRosterCache = {
      path: "",
      size: -1,
      mtimeMs: -1,
      instanceRoster: [],
      instanceAliveRoster: [],
      instanceRosterLastEvent: ""
    };
    return createRosterSnapshot();
  }

  const fileStat = stat || await fs.promises.stat(normalizedPath).catch(() => null);
  if (!fileStat || !fileStat.isFile()) {
    return createRosterSnapshot();
  }

  if (
    monitorRosterCache.path === normalizedPath &&
    monitorRosterCache.size === fileStat.size &&
    monitorRosterCache.mtimeMs === fileStat.mtimeMs
  ) {
    return {
      instanceRoster: [...monitorRosterCache.instanceRoster],
      instanceAliveRoster: [...monitorRosterCache.instanceAliveRoster],
      instanceRosterLastEvent: monitorRosterCache.instanceRosterLastEvent
    };
  }

  const content = await fs.promises.readFile(normalizedPath, "utf8").catch(() => "");
  const snapshot = rebuildRosterSnapshotFromText(content);
  monitorRosterCache = {
    path: normalizedPath,
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    instanceRoster: [...snapshot.instanceRoster],
    instanceAliveRoster: [...snapshot.instanceAliveRoster],
    instanceRosterLastEvent: snapshot.instanceRosterLastEvent
  };
  return snapshot;
}

function normalizeAddress(address) {
  return String(address || "").trim().replace(/\0+$/g, "").toLowerCase();
}

function readOscString(buffer, offset) {
  let end = offset;
  while (end < buffer.length && buffer[end] !== 0) {
    end += 1;
  }
  const value = buffer.toString("utf8", offset, end);
  end = end < buffer.length ? end + 1 : end;
  while (end % 4 !== 0) {
    end += 1;
  }
  return { value, offset: end };
}

function readOscValue(buffer, offset, tag) {
  switch (tag) {
    case "i":
      return { value: buffer.readInt32BE(offset), offset: offset + 4 };
    case "f":
      return { value: buffer.readFloatBE(offset), offset: offset + 4 };
    case "s":
      return readOscString(buffer, offset);
    case "b": {
      const size = buffer.readInt32BE(offset);
      const start = offset + 4;
      const end = start + size;
      let next = end;
      while (next % 4 !== 0) {
        next += 1;
      }
      return { value: buffer.subarray(start, end), offset: next };
    }
    case "T":
      return { value: true, offset };
    case "F":
      return { value: false, offset };
    case "N":
    case "I":
      return { value: null, offset };
    default:
      return { value: null, offset };
  }
}

function parseOscPacket(buffer, offset = 0) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return [];
  const { value: address, offset: afterAddress } = readOscString(buffer, offset);
  if (!address) return [];

  if (address === "#bundle") {
    let current = afterAddress + 8;
    const messages = [];
    while (current + 4 <= buffer.length) {
      const size = buffer.readInt32BE(current);
      current += 4;
      if (!Number.isFinite(size) || size <= 0 || current + size > buffer.length) break;
      messages.push(...parseOscPacket(buffer.subarray(current, current + size), 0));
      current += size;
    }
    return messages;
  }

  if (afterAddress >= buffer.length) return [{ address, args: [] }];
  const { value: typeTags, offset: afterTypeTags } = readOscString(buffer, afterAddress);
  const args = [];
  let current = afterTypeTags;
  for (const tag of String(typeTags || "").slice(1)) {
    const result = readOscValue(buffer, current, tag);
    args.push(result.value);
    current = result.offset;
  }
  return [{ address, args, typeTags }];
}

function snapshotOscState() {
  const liveRecord = buildLiveRoundRecord();
  return {
    monitoredFilePath: activeLogFile,
    monitoredResolvedPath: activeLogFile,
    monitoredRequestedPath: manualMonitorLogFile,
    monitoredDirectory: getVrcLogDirectory(),
    monitorMode: manualMonitorLogFile ? "manual" : "auto",
    monitorStatus: activeLogFile ? (manualMonitorLogFile ? "monitoring-manual" : "monitoring-auto") : "idle",
    note: oscLiveState.note,
    rawRoundType: oscLiveState.roundType,
    roundType: liveRecord ? liveRecord.roundType : null,
    roundPhase: oscLiveState.roundPhase,
    roundTypeLabel: oscLiveState.roundTypeLabel,
    mapId: oscLiveState.mapId,
    mapName: oscLiveState.mapName,
    playerCount: oscLiveState.playerCount,
    terrorCount: oscLiveState.terrorCount,
    terrorIds: [...oscLiveState.terrorIds],
    terrorData: oscLiveState.terrorData.map(item => ({ ...item })),
    result: oscLiveState.result,
    heldItem: oscLiveState.heldItem,
    instanceRoster: [...oscLiveState.instanceRoster],
    instanceAliveRoster: [...oscLiveState.instanceAliveRoster],
    instanceRosterLastEvent: oscLiveState.instanceRosterLastEvent,
    lastAddress: oscLiveState.lastAddress,
    lastMessageAt: oscLiveState.lastMessageAt,
    raw: { ...oscLiveState.raw },
    liveRecord,
    liveRecords: liveRoundHistory.map(record => cloneLiveRoundRecord(record)),
    monitorRawLines: monitorRawLines.map(entry => ({ ...entry }))
  };
}

function cloneLiveRoundRecord(record) {
  return {
    ...record,
    terrorData: Array.isArray(record.terrorData) ? record.terrorData.map(item => ({ ...item })) : [],
    terrorLabels: Array.isArray(record.terrorLabels) ? [...record.terrorLabels] : [],
    players: Array.isArray(record.players) ? [...record.players] : [],
    instanceRoster: Array.isArray(record.instanceRoster) ? [...record.instanceRoster] : [],
    instanceAliveRoster: Array.isArray(record.instanceAliveRoster) ? [...record.instanceAliveRoster] : [],
    raw: record.raw && typeof record.raw === "object" ? { ...record.raw } : {}
  };
}

function buildLiveRoundRecord() {
  if (oscLiveState.roundPhase === "waiting") return null;
  const terrorData = Array.isArray(oscLiveState.terrorData)
    ? oscLiveState.terrorData.map(item => ({ ...item }))
    : [];
  const identity = TonRounds.resolve({ ...oscLiveState, terrorData });
  const resolvedRoundType = identity.roundType;
  return {
    recordKey: `live:${liveRoundSequence}`,
    sourceIndex: liveRoundSequence,
    sourceFileIndex: Number.MAX_SAFE_INTEGER,
    sourceFile: activeLogFile,
    timestamp: new Date(oscLiveState.startedAt || oscLiveState.lastMessageAt || Date.now()).toISOString(),
    roundPhase: oscLiveState.roundPhase,
    specialRoundName: identity.specialName,
    terrorDataSource: oscLiveState.terrorDataSource,
    roundIdentity: identity,
    note: oscLiveState.note,
    itemName: oscLiveState.heldItem || "",
    mapId: oscLiveState.mapId,
    mapName: oscLiveState.mapName,
    rawRoundType: oscLiveState.roundType,
    roundType: resolvedRoundType,
    roundTypeExtra: oscLiveState.roundTypeLabel,
    playerCount: oscLiveState.playerCount,
    players: [],
    instanceRoster: [...oscLiveState.instanceRoster],
    instanceAliveRoster: [...oscLiveState.instanceAliveRoster],
    terrorData,
    terrorLabels: terrorData
      .map(item => {
        const id = Number(item && item.i);
        return Number.isFinite(id) ? String(id) : "";
      })
      .filter(Boolean),
    terrorCount: identity.terrorCount,
    expectedTerrorCount: identity.expectedTerrorCount,
    terrorComposition: identity.composition,
    result: oscLiveState.result,
    errors: "",
    content: "",
    contentLength: 0,
    instanceRosterLastEvent: oscLiveState.instanceRosterLastEvent,
    raw: { ...oscLiveState.raw }
  };
}

function beginLiveRound() {
  if (oscLiveState.roundPhase === "active") finalizeLiveRound();
  liveRoundSequence += 1;
  Object.assign(oscLiveState, {
    roundPhase: "active", startedAt: Date.now(), note: "", specialRoundName: "",
    roundType: null, roundTypeLabel: "", mapId: null, mapName: "",
    playerCount: null, terrorCount: null, terrorIds: [], terrorData: [], terrorDataSource: "",
    result: null, instanceAliveRoster: [...oscLiveState.instanceRoster], raw: {}
  });
}

function finalizeLiveRound() {
  if (oscLiveState.roundPhase !== "active") return false;
  oscLiveState.roundPhase = "ended";
  const record = buildLiveRoundRecord();
  liveRoundHistory.push(cloneLiveRoundRecord(record));
  return true;
}

function applyLiveOscRecord(partial = {}) {
  let changed = false;
  if (partial.reset) {
    oscLiveState.roundPhase = "waiting";
    oscLiveState.startedAt = 0;
    oscLiveState.specialRoundName = "";
    oscLiveState.terrorDataSource = "";
    oscLiveState.note = "";
    oscLiveState.roundType = null;
    oscLiveState.roundTypeLabel = "";
    oscLiveState.mapId = null;
    oscLiveState.mapName = "";
    oscLiveState.playerCount = null;
    oscLiveState.terrorCount = null;
    oscLiveState.terrorIds = [];
    oscLiveState.terrorData = [];
    oscLiveState.result = null;
    oscLiveState.heldItem = null;
    oscLiveState.instanceRoster = [];
    oscLiveState.instanceAliveRoster = [];
    oscLiveState.instanceRosterLastEvent = "";
    oscLiveState.raw = {};
    liveRoundHistory = [];
    liveRoundSequence = 0;
    monitorRawLines = [];
    changed = true;
  }

  if (partial.start || (oscLiveState.roundPhase === "waiting" &&
      [partial.roundType, partial.roundTypeLabel, partial.mapId, partial.terrorData, partial.terrorIds]
        .some(value => value !== undefined && value !== null && value !== ""))) {
    beginLiveRound();
    changed = true;
  }
  if (partial.specialRoundName !== undefined) {
    oscLiveState.specialRoundName = String(partial.specialRoundName || "");
    changed = true;
  }
  if (partial.terrorDataSource !== undefined) {
    oscLiveState.terrorDataSource = partial.terrorDataSource;
    changed = true;
  }

  if (partial.note !== undefined) {
    const next = String(partial.note || "");
    if (oscLiveState.note !== next) changed = true;
    oscLiveState.note = next;
  }
  if (partial.roundType !== undefined) {
    const next = coerceNumber(partial.roundType);
    if (oscLiveState.roundType !== next) changed = true;
    oscLiveState.roundType = next;
  }
  if (partial.roundTypeLabel !== undefined) {
    const next = String(partial.roundTypeLabel || "");
    if (oscLiveState.roundTypeLabel !== next) changed = true;
    oscLiveState.roundTypeLabel = next;
  }
  if (partial.mapId !== undefined) {
    const next = coerceNumber(partial.mapId);
    if (oscLiveState.mapId !== next) changed = true;
    oscLiveState.mapId = next;
  }
  if (partial.mapName !== undefined) {
    const next = String(partial.mapName || "");
    if (oscLiveState.mapName !== next) changed = true;
    oscLiveState.mapName = next;
  }
  if (partial.playerCount !== undefined) {
    const next = coerceNumber(partial.playerCount);
    if (oscLiveState.playerCount !== next) changed = true;
    oscLiveState.playerCount = next;
  }
  if (partial.terrorCount !== undefined) {
    const next = coerceNumber(partial.terrorCount);
    if (oscLiveState.terrorCount !== next) changed = true;
    oscLiveState.terrorCount = next;
  }
  if (partial.result !== undefined) {
    const next = partial.result === null ? null : Number(partial.result);
    if (oscLiveState.result !== next) changed = true;
    oscLiveState.result = Number.isFinite(next) ? next : null;
  }
  if (partial.heldItem !== undefined) {
    const next = partial.heldItem === null ? null : String(partial.heldItem || "").trim() || null;
    if (oscLiveState.heldItem !== next) changed = true;
    oscLiveState.heldItem = next;
  }

  if (Array.isArray(partial.instanceRoster)) {
    const next = partial.instanceRoster.map(normalizePlayerName).filter(Boolean);
    if (JSON.stringify(oscLiveState.instanceRoster) !== JSON.stringify(next)) changed = true;
    oscLiveState.instanceRoster = next;
  }

  if (partial.instanceRosterAdd !== undefined) {
    const name = normalizePlayerName(partial.instanceRosterAdd);
    if (name && !oscLiveState.instanceRoster.includes(name)) {
      oscLiveState.instanceRoster = [...oscLiveState.instanceRoster, name];
      changed = true;
    }
    if (name && !oscLiveState.instanceAliveRoster.includes(name)) {
      oscLiveState.instanceAliveRoster = [...oscLiveState.instanceAliveRoster, name];
      changed = true;
    }
  }

  if (partial.instanceRosterRemove !== undefined) {
    const name = normalizePlayerName(partial.instanceRosterRemove);
    if (name && oscLiveState.instanceRoster.includes(name)) {
      oscLiveState.instanceRoster = oscLiveState.instanceRoster.filter(player => player !== name);
      changed = true;
    }
    if (name && oscLiveState.instanceAliveRoster.includes(name)) {
      oscLiveState.instanceAliveRoster = oscLiveState.instanceAliveRoster.filter(player => player !== name);
      changed = true;
    }
  }

  if (partial.instanceAliveRoster !== undefined) {
    const next = partial.instanceAliveRoster.map(normalizePlayerName).filter(Boolean);
    if (JSON.stringify(oscLiveState.instanceAliveRoster) !== JSON.stringify(next)) changed = true;
    oscLiveState.instanceAliveRoster = next;
  }

  if (partial.instanceAliveRosterAdd !== undefined) {
    const name = normalizePlayerName(partial.instanceAliveRosterAdd);
    if (name && !oscLiveState.instanceAliveRoster.includes(name)) {
      oscLiveState.instanceAliveRoster = [...oscLiveState.instanceAliveRoster, name];
      changed = true;
    }
  }

  if (partial.instanceAliveRosterRemove !== undefined) {
    const name = normalizePlayerName(partial.instanceAliveRosterRemove);
    if (name && oscLiveState.instanceAliveRoster.includes(name)) {
      oscLiveState.instanceAliveRoster = oscLiveState.instanceAliveRoster.filter(player => player !== name);
      changed = true;
    }
  }

  if (partial.instanceRosterLastEvent !== undefined) {
    const next = String(partial.instanceRosterLastEvent || "");
    if (oscLiveState.instanceRosterLastEvent !== next) changed = true;
    oscLiveState.instanceRosterLastEvent = next;
  }

  if (Array.isArray(partial.terrorIds)) {
    const next = partial.terrorIds.map(coerceNumber).filter(Number.isFinite);
    if (JSON.stringify(oscLiveState.terrorIds) !== JSON.stringify(next)) changed = true;
    oscLiveState.terrorIds = next;
  }

  if (Array.isArray(partial.terrorData)) {
    oscLiveState.terrorDataSource = partial.terrorDataSource || "";
    const next = partial.terrorData
      .filter(item => item && typeof item === "object")
      .map(item => ({
        ...item,
        i: coerceNumber(item.i),
        g: item.g !== undefined ? item.g : undefined
      })).filter(item => item.i !== null);
    if (JSON.stringify(oscLiveState.terrorData) !== JSON.stringify(next)) changed = true;
    oscLiveState.terrorData = next;
    oscLiveState.terrorIds = next.map(item => item.i).filter(id => id !== null);
  } else if (Array.isArray(partial.terrorIds)) {
    oscLiveState.terrorDataSource = "";
    const next = oscLiveState.terrorIds.map(id => ({ i: id }));
    if (JSON.stringify(oscLiveState.terrorData) !== JSON.stringify(next)) changed = true;
    oscLiveState.terrorData = next;
  }

  // End markers can arrive before the result. Update the same saved round.
  if (oscLiveState.roundPhase === "ended" && partial.result !== undefined) {
    const saved = liveRoundHistory.find(record => record.recordKey === `live:${liveRoundSequence}`);
    if (saved) saved.result = oscLiveState.result;
  }
  oscLiveState.lastMessageAt = Date.now();
  return changed;
}

function applyLiveOscMessage(message) {
  const address = normalizeAddress(message && message.address);
  const args = Array.isArray(message && message.args) ? message.args : [];
  const first = args[0];
  oscLiveState.lastAddress = message && message.address ? String(message.address) : "";
  oscLiveState.raw[address] = args.length <= 1 ? first : [...args];

  if (address === "/tonsave/live/reset" || address === "/tonsave/reset") {
    applyLiveOscRecord({ reset: true });
    return true;
  }

  if (address === "/tonsave/live/record" || address === "/tonsave/record") {
    const candidate = typeof first === "string" ? first : (args.length ? JSON.stringify(args[0]) : "");
    if (candidate) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === "object") {
          applyLiveOscRecord({
            start: parsed.start === true,
            note: parsed.note ?? parsed.Note,
            result: parsed.result ?? parsed.RResult,
            specialRoundName: parsed.specialRoundName,
            roundTypeLabel: parsed.roundTypeLabel ?? parsed.RType,
            roundType: parsed.roundType ?? parsed.RT ?? parsed.rt,
            mapId: parsed.mapId ?? parsed.MapID ?? parsed.mapID,
            playerCount: parsed.playerCount ?? parsed.pc,
            terrorCount: parsed.terrorCount ?? parsed.TDCount ?? parsed.tdCount,
            terrorIds: Array.isArray(parsed.terrorIds) ? parsed.terrorIds : undefined,
            terrorData: Array.isArray(parsed.terrorData ?? parsed.TD) ? (parsed.terrorData ?? parsed.TD) : undefined
          });
          return true;
        }
      } catch (error) {
        log.warn("Failed to parse live OSC record", error);
      }
    }
  }

  const key = {
    "/tonsave/live/note": "note",
    "/avatar/parameters/tonsave_note": "note",
    "/avatar/parameters/note": "note",
    "/tonsave/live/roundtype": "roundType",
    "/tonsave/live/rt": "roundType",
    "/avatar/parameters/tonsave_roundtype": "roundType",
    "/avatar/parameters/roundtype": "roundType",
    "/avatar/parameters/rt": "roundType",
    "/tonsave/live/mapid": "mapId",
    "/avatar/parameters/tonsave_mapid": "mapId",
    "/avatar/parameters/mapid": "mapId",
    "/tonsave/live/playercount": "playerCount",
    "/tonsave/live/pc": "playerCount",
    "/avatar/parameters/tonsave_playercount": "playerCount",
    "/avatar/parameters/playercount": "playerCount",
    "/avatar/parameters/pc": "playerCount",
    "/tonsave/live/terrorcount": "terrorCount",
    "/tonsave/live/tdcount": "terrorCount",
    "/avatar/parameters/tonsave_terrorcount": "terrorCount",
    "/avatar/parameters/terrorcount": "terrorCount",
    "/avatar/parameters/tdcount": "terrorCount",
    "/tonsave/live/terrorids": "terrorIds"
  }[address];

  if (!key) {
    return false;
  }

  switch (key) {
    case "note":
      applyLiveOscRecord({ note: first });
      break;
    case "roundType":
      applyLiveOscRecord({ roundType: first });
      break;
    case "mapId":
      applyLiveOscRecord({ mapId: first });
      break;
    case "playerCount":
      applyLiveOscRecord({ playerCount: first });
      break;
    case "terrorCount":
      applyLiveOscRecord({ terrorCount: first });
      break;
    case "terrorIds":
      applyLiveOscRecord({
        terrorIds: args.map(coerceNumber).filter(Number.isFinite)
      });
      break;
  }

  return true;
}

function startOscListener() {
  if (oscSocket) return;
  const port = Number(process.env.TONSAVE_OSC_PORT) || 9001;
  oscSocket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  oscSocket.on("message", buffer => {
    try {
      const messages = parseOscPacket(buffer);
      for (const message of messages) {
        if (!message || !message.address) continue;
        const handled = applyLiveOscMessage(message);
        broadcastOscMessage({
          address: message.address,
          args: Array.isArray(message.args) ? message.args : [],
          handled,
          state: snapshotOscState(),
          receivedAt: Date.now()
        });
      }
    } catch (error) {
      log.error("Failed to parse OSC packet", error);
    }
  });
  oscSocket.on("error", error => {
    log.error("OSC listener error", error);
    try {
      oscSocket.close();
    } catch {
      /* ignore */
    }
    oscSocket = null;
  });
  oscSocket.bind(port, "127.0.0.1", () => {
    log.info(`OSC listener ready on 127.0.0.1:${port}`);
  });
}

function stopOscListener() {
  if (!oscSocket) return;
  try {
    oscSocket.close();
  } catch {
    /* ignore */
  }
  oscSocket = null;
}

function createAchievementsWindow() {
  if (achievementsWindow && !achievementsWindow.isDestroyed()) {
    achievementsWindow.focus();
    return achievementsWindow;
  }

  achievementsWindow = new BrowserWindow({
    width: 980,
    height: 860,
    minWidth: 860,
    minHeight: 680,
    backgroundColor: "#f6f4ef",
    title: "実績",
    icon: iconPath,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "preload.js")
    }
  });

  achievementsWindow.loadFile(path.join(__dirname, "outputs", "ton-save-analyzer.html"), {
    query: { view: "achievements" }
  });

  achievementsWindow.on("closed", () => {
    achievementsWindow = null;
  });

  return achievementsWindow;
}

function createLogMonitorWindow() {
  if (logMonitorWindow && !logMonitorWindow.isDestroyed()) {
    logMonitorWindow.focus();
    return logMonitorWindow;
  }

  logMonitorWindow = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 920,
    minHeight: 640,
    backgroundColor: "#f6f4ef",
    title: "監視先",
    icon: iconPath,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "preload.js")
    }
  });

  logMonitorWindow.loadFile(path.join(__dirname, "outputs", "ton-save-analyzer.html"), {
    query: { view: "monitor" }
  });

  logMonitorWindow.on("closed", () => {
    logMonitorWindow = null;
  });

  return logMonitorWindow;
}

function createSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return settingsWindow;
  }
  settingsWindow = new BrowserWindow({
    width: 760, height: 560, minWidth: 620, minHeight: 480,
    backgroundColor: "#f6f4ef", title: "設定", icon: iconPath,
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      preload: path.join(__dirname, "preload.js")
    }
  });
  settingsWindow.loadFile(path.join(__dirname, "outputs", "ton-save-analyzer.html"), {
    query: { view: "settings" }
  });
  settingsWindow.on("closed", () => { settingsWindow = null; });
  return settingsWindow;
}

function broadcastRoundOverlayVisibility(visible) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win !== roundOverlayWindow && !win.isDestroyed()) {
      win.webContents.send("ui:round-overlay-visibility", Boolean(visible));
    }
  }
}

function createRoundOverlayWindow() {
  roundOverlayVisibleRequested = true;
  if (roundOverlayWindow && !roundOverlayWindow.isDestroyed()) {
    roundOverlayWindow.showInactive();
    roundOverlayWindow.setAlwaysOnTop(true, "screen-saver", 1);
    broadcastRoundOverlayVisibility(true);
    return roundOverlayWindow;
  }
  const area = screen.getPrimaryDisplay().workArea;
  const width = roundOverlayBounds ? roundOverlayBounds.width : 240;
  const height = roundOverlayBounds ? roundOverlayBounds.height : 116;
  roundOverlayWindow = new BrowserWindow({
    width, height, minWidth: 180, minHeight: 102,
    x: roundOverlayBounds ? roundOverlayBounds.x : area.x + area.width - width - 16,
    y: roundOverlayBounds ? roundOverlayBounds.y : area.y + 16,
    frame: false, transparent: true, backgroundColor: "#00000000",
    alwaysOnTop: true, skipTaskbar: true, show: false, movable: true,
    maximizable: false, minimizable: false, fullscreenable: false,
    title: "ラウンド状況", icon: iconPath,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true,
      preload: path.join(__dirname, "preload.js") }
  });
  const overlay = roundOverlayWindow;
  overlay.setAlwaysOnTop(true, "screen-saver", 1);
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlay.once("ready-to-show", () => {
    if (!overlay.isDestroyed()) {
      overlay.showInactive();
      broadcastRoundOverlayVisibility(true);
    }
  });
  overlay.on("close", () => { roundOverlayBounds = overlay.getBounds(); });
  overlay.on("closed", () => {
    roundOverlayWindow = null;
    broadcastRoundOverlayVisibility(false);
  });
  overlay.loadFile(path.join(__dirname, "outputs", "round-overlay.html"));
  return overlay;
}

function setRoundOverlayVisibility(visible) {
  roundOverlayVisibleRequested = Boolean(visible);
  if (visible) {
    createRoundOverlayWindow();
    return true;
  }
  if (roundOverlayWindow && !roundOverlayWindow.isDestroyed()) {
    roundOverlayBounds = roundOverlayWindow.getBounds();
    roundOverlayWindow.hide();
  }
  broadcastRoundOverlayVisibility(false);
  return false;
}

function maintainRoundOverlayWindow() {
  if (!roundOverlayVisibleRequested) return;
  if (!roundOverlayWindow || roundOverlayWindow.isDestroyed()) {
    createRoundOverlayWindow();
    return;
  }
  const bounds = roundOverlayWindow.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const x = Math.min(Math.max(bounds.x, area.x), area.x + area.width - bounds.width);
  const y = Math.min(Math.max(bounds.y, area.y), area.y + area.height - bounds.height);
  if (x !== bounds.x || y !== bounds.y) roundOverlayWindow.setBounds({ ...bounds, x, y });
  roundOverlayWindow.setAlwaysOnTop(true, "screen-saver", 1);
  roundOverlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  if (!roundOverlayWindow.isVisible()) roundOverlayWindow.showInactive();
}

function startRoundOverlayWatchdog() {
  if (roundOverlayTopmostTimer) return;
  roundOverlayTopmostTimer = setInterval(maintainRoundOverlayWindow, 2000);
  if (roundOverlayTopmostTimer.unref) roundOverlayTopmostTimer.unref();
}

function padOscBuffer(buffer) {
  const remainder = buffer.length % 4;
  if (remainder === 0) return buffer;
  return Buffer.concat([buffer, Buffer.alloc(4 - remainder)]);
}

function encodeOscString(value) {
  return padOscBuffer(Buffer.from(`${String(value)}\0`, "utf8"));
}

function encodeOscValue(value) {
  if (typeof value === "boolean") {
    return { type: value ? "T" : "F", data: Buffer.alloc(0) };
  }
  if (Number.isInteger(value)) {
    const data = Buffer.alloc(4);
    data.writeInt32BE(value, 0);
    return { type: "i", data };
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const data = Buffer.alloc(4);
    data.writeFloatBE(value, 0);
    return { type: "f", data };
  }
  return { type: "s", data: encodeOscString(value) };
}

function encodeOscMessage(address, args = []) {
  const typeTags = [","];
  const chunks = [encodeOscString(address)];

  for (const arg of args) {
    const encoded = encodeOscValue(arg);
    typeTags.push(encoded.type);
    if (encoded.data.length > 0) {
      chunks.push(encoded.data);
    }
  }

  chunks.unshift(encodeOscString(typeTags.join("")));
  return Buffer.concat(chunks);
}

function sendOscMessage(message) {
  const host = message && message.host ? String(message.host) : "127.0.0.1";
  const port = Number(message && message.port) || 9000;
  const address = message && message.address ? String(message.address) : "";
  const args = Array.isArray(message && message.args) ? message.args : [];

  if (!address) {
    throw new Error("OSC address is required");
  }

  const packet = encodeOscMessage(address, args);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    socket.once("error", error => {
      socket.close();
      reject(error);
    });
    socket.send(packet, port, host, error => {
      socket.close();
      if (error) reject(error);
      else resolve();
    });
  });
}

function setupAutoUpdater() {
  if (!autoUpdater) return;

  autoUpdater.autoDownload = true;
  updateState.currentVersion = app.getVersion();
  setUpdateState({
    status: "idle",
    currentVersion: app.getVersion(),
    latestVersion: "",
    downloadedVersion: "",
    percent: 0,
    info: null,
    error: ""
  });
  autoUpdater.on("checking-for-update", () => {
    log.info("Checking for updates...");
    setUpdateState({
      status: "checking",
      currentVersion: app.getVersion(),
      error: ""
    });
  });

  autoUpdater.on("update-available", info => {
    log.info("Update available", info && info.version ? info.version : "");
    setUpdateState({
      status: "available",
      latestVersion: info && info.version ? String(info.version) : "",
      info: info || null,
      error: ""
    });
  });

  autoUpdater.on("update-not-available", info => {
    log.info("No update available", info && info.version ? info.version : "");
    setUpdateState({
      status: "none",
      latestVersion: info && info.version ? String(info.version) : "",
      info: info || null,
      percent: 0,
      error: ""
    });
  });

  autoUpdater.on("download-progress", progress => {
    log.info(`Update download progress: ${progress.percent.toFixed(1)}%`);
    setUpdateState({
      status: "downloading",
      percent: Number(progress && progress.percent) || 0,
      info: progress || null,
      error: ""
    });
  });

  autoUpdater.on("update-downloaded", info => {
    setUpdateState({
      status: "downloaded",
      downloadedVersion: info && info.version ? String(info.version) : updateState.latestVersion,
      info: info || null,
      percent: 100,
      error: ""
    });
  });

  autoUpdater.on("error", error => {
    log.error("Auto update error", error);
    setUpdateState({
      status: "error",
      error: error && error.message ? error.message : String(error || "Update error")
    });
  });

  autoUpdater.checkForUpdates().catch(error => {
    log.error("Update check failed", error);
    setUpdateState({
      status: "error",
      error: error && error.message ? error.message : String(error || "Update check failed")
    });
  });
}

ipcMain.handle("osc:send", async (_event, message) => {
  await sendOscMessage(message);
  return true;
});
ipcMain.handle("app:get-asset-path", (_event, fileName) => resolveAssetPath(fileName));

ipcMain.handle("discord:send", async event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return {ok:false, error:"メイン画面から操作してください"};
  const url = require("./scripts/discord-relay-config.js").endpoint;
  if (!url) return {ok:false, error:"送信サービスの準備中です"};
  try {
    const response = await fetch(url, {method:"POST", redirect:"error", signal:AbortSignal.timeout(10000)});
    return response.ok ? {ok:true} : {ok:false, error:`送信に失敗しました（HTTP ${response.status}）`};
  } catch { return {ok:false, error:"Discordへ接続できませんでした"}; }
});

ipcMain.handle("files:remember", async (event, paths) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return false;
  const valid = Array.isArray(paths) ? paths.filter(p => typeof p === "string" && path.isAbsolute(p) && /\.(json|txt|log)$/i.test(p)) : [];
  await fs.promises.writeFile(path.join(app.getPath("userData"), "last-imports.json"), JSON.stringify(valid), "utf8");
  return true;
});

ipcMain.handle("files:restore", async event => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return [];
  let paths;
  try { paths = JSON.parse(await fs.promises.readFile(path.join(app.getPath("userData"), "last-imports.json"), "utf8")); } catch { return []; }
  if (!Array.isArray(paths)) return [];
  const valid = paths.filter(p => typeof p === "string" && path.isAbsolute(p) && /\.(json|txt|log)$/i.test(p));
  const results = [];
  for (let index = 0; index < valid.length; index += 32) {
    const batch = await Promise.all(valid.slice(index, index + 32).map(async p => {
      try { return { name: path.basename(p), content: await fs.promises.readFile(p, "utf8") }; }
      catch { return { name: path.basename(p), error: true }; }
    }));
    results.push(...batch);
  }
  return results;
});

ipcMain.handle("log:get-state", () => snapshotOscState());
ipcMain.handle("osc:get-state", () => snapshotOscState());
ipcMain.handle("log:get-monitor-info", async () => {
  const resolved = await resolveMonitoredLogFile();
  const monitoredPath = resolved && resolved.path ? resolved.path : activeLogFile;
  let fileSize = 0;
  let fileUpdatedAt = 0;
  let rosterSnapshot = createRosterSnapshot();
  if (monitoredPath) {
    const stat = await fs.promises.stat(monitoredPath).catch(() => null);
    if (stat && stat.isFile()) {
      fileSize = stat.size;
      fileUpdatedAt = stat.mtimeMs;
      rosterSnapshot = await getRosterSnapshotForPath(monitoredPath, stat).catch(() => createRosterSnapshot());
    }
  }
  return {
    monitoredFilePath: activeLogFile,
    monitoredResolvedPath: monitoredPath,
    monitoredRequestedPath: manualMonitorLogFile,
    monitoredDirectory: getVrcLogDirectory(),
    monitorMode: manualMonitorLogFile ? "manual" : "auto",
    monitorStatus: activeLogFile ? (manualMonitorLogFile ? "monitoring-manual" : "monitoring-auto") : "idle",
    monitorFileName: monitoredPath ? path.basename(monitoredPath) : "",
    monitorFileSize: fileSize,
    monitorFileUpdatedAt: fileUpdatedAt,
    lastMessageAt: oscLiveState.lastMessageAt,
    instanceRoster: rosterSnapshot.instanceRoster,
    instanceAliveRoster: rosterSnapshot.instanceAliveRoster,
    instanceRosterLastEvent: rosterSnapshot.instanceRosterLastEvent,
    monitorRawLines: monitorRawLines.map(entry => ({ ...entry }))
  };
});
ipcMain.handle("log:set-monitor-path", async (_event, filePath) => {
  const normalized = String(filePath || "").trim();
  if (!normalized) {
    manualMonitorLogFile = "";
    await refreshDebugLogTail().catch(error => log.warn("Failed to refresh auto monitor path", error));
    return { ok: true, ...snapshotOscState() };
  }

  const resolved = await validateMonitorLogFile(normalized);
  if (!resolved) {
    return {
      ok: false,
      error: "指定したファイルが見つかりません"
    };
  }

  manualMonitorLogFile = resolved;
  await refreshDebugLogTail().catch(error => log.warn("Failed to refresh manual monitor path", error));
  return { ok: true, ...snapshotOscState() };
});
ipcMain.handle("update:get-state", () => snapshotUpdateState());
ipcMain.handle("update:check", async () => {
  if (!autoUpdater) {
    return snapshotUpdateState();
  }
  setUpdateState({
    status: "checking",
    currentVersion: app.getVersion(),
    error: ""
  });
  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    log.error("Manual update check failed", error);
    setUpdateState({
      status: "error",
      error: error && error.message ? error.message : String(error || "Update check failed")
    });
  }
  return snapshotUpdateState();
});
ipcMain.handle("update:install", async () => {
  if (!autoUpdater || updateState.status !== "downloaded") {
    return false;
  }
  autoUpdater.quitAndInstall(false, true);
  return true;
});

ipcMain.handle("ui:open-achievements", () => {
  createAchievementsWindow();
  return true;
});

ipcMain.handle("ui:open-round-overlay", () => {
  createRoundOverlayWindow();
  return true;
});

ipcMain.handle("ui:get-round-overlay-visibility", () => {
  return Boolean(roundOverlayWindow && !roundOverlayWindow.isDestroyed() && roundOverlayWindow.isVisible());
});

ipcMain.handle("ui:set-round-overlay-visibility", (_event, visible) => {
  return setRoundOverlayVisibility(Boolean(visible));
});

ipcMain.handle("ui:set-round-overlay-height", (event, height) => {
  if (!roundOverlayWindow || roundOverlayWindow.isDestroyed() || event.sender !== roundOverlayWindow.webContents) return false;
  const nextHeight = Math.max(116, Math.min(170, Math.round(Number(height) || 116)));
  const bounds = roundOverlayWindow.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const y = Math.min(bounds.y, area.y + area.height - nextHeight);
  roundOverlayWindow.setBounds({ ...bounds, y, height: nextHeight });
  roundOverlayWindow.setAlwaysOnTop(true, "screen-saver", 1);
  roundOverlayBounds = roundOverlayWindow.getBounds();
  return true;
});

ipcMain.handle("ui:open-log-monitor", () => {
  createLogMonitorWindow();
  return true;
});

ipcMain.handle("ui:open-settings", () => {
  createSettingsWindow();
  return true;
});

ipcMain.handle("ui:choose-sound-file", async event => {
  const owner = BrowserWindow.fromWebContents(event.sender) || settingsWindow || mainWindow;
  const result = await dialog.showOpenDialog(owner, {
    title: "ラウンド終了サウンドを選択",
    properties: ["openFile"],
    filters: [
      { name: "Audio", extensions: ["mp3", "wav", "ogg", "m4a", "aac", "flac"] },
      { name: "All files", extensions: ["*"] }
    ]
  });
  if (result.canceled || !result.filePaths.length) return null;
  const filePath = result.filePaths[0];
  return { name: path.basename(filePath), url: pathToFileURL(filePath).href };
});

app.whenReady().then(() => {
  const window = createWindow();
  window.webContents.once("did-finish-load", () => {
    setTimeout(() => {
      if (!window.isDestroyed()) {
        startRoundOverlayWatchdog();
        startDebugLogWatcher();
      }
    }, 150);
    if (app.isPackaged) setTimeout(setupAutoUpdater, 3000);
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", () => {
  roundOverlayVisibleRequested = false;
  if (roundOverlayTopmostTimer) clearInterval(roundOverlayTopmostTimer);
  roundOverlayTopmostTimer = null;
});

app.on("before-quit", () => {
  stopDebugLogWatcher();
  stopOscListener();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
