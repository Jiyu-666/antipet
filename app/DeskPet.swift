import AppKit
import ApplicationServices
import Carbon
import Darwin
import Foundation
import ImageIO
import Network
import QuartzCore
import SQLite3
import UniformTypeIdentifiers
import UserNotifications

// MARK: - Paths & Config

enum PetWindowLevelMode: String {
    case topmost   // Strong always-on-top (99 / card 100, safely below NSMenu 101)
    case floating  // Standard floating (3 / card 4, above normal windows only)
    case normal    // Desktop / normal layer (0 / card 3, allows other apps to cover pet)

    var petLevel: NSWindow.Level {
        switch self {
        case .topmost:
            return NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) - 2)
        case .floating:
            return .floating
        case .normal:
            return .normal
        }
    }

    var cardLevel: NSWindow.Level {
        switch self {
        case .topmost:
            return NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) - 1)
        case .floating:
            return NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.floatingWindow)) + 1)
        case .normal:
            return .floating
        }
    }

    var collectionBehavior: NSWindow.CollectionBehavior {
        switch self {
        case .topmost, .floating:
            return [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
        case .normal:
            return [.canJoinAllSpaces, .ignoresCycle, .stationary]
        }
    }

    var isAlwaysOnTop: Bool {
        self != .normal
    }
}

struct PetConfig: Codable {
    var skin: String = "builtin:pixel-ghost"
    var scale: Double = 1.0
    var posX: Double? = nil
    var posY: Double? = nil
    var notificationsEnabled: Bool = true
    var autoHideFullscreen: Bool = true
    var autoSwitchConversation: Bool = true
    var autoPopOnUrgent: Bool = false
    var autoStart: Bool = true
    var visible: Bool = true
    var windowLevelMode: String = PetWindowLevelMode.topmost.rawValue
    var port: Int = 47921

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let defaults = PetConfig()
        skin = try c.decodeIfPresent(String.self, forKey: .skin) ?? defaults.skin
        scale = try c.decodeIfPresent(Double.self, forKey: .scale) ?? defaults.scale
        posX = try c.decodeIfPresent(Double.self, forKey: .posX)
        posY = try c.decodeIfPresent(Double.self, forKey: .posY)
        notificationsEnabled = try c.decodeIfPresent(Bool.self, forKey: .notificationsEnabled) ?? defaults.notificationsEnabled
        autoHideFullscreen = try c.decodeIfPresent(Bool.self, forKey: .autoHideFullscreen) ?? defaults.autoHideFullscreen
        autoSwitchConversation = try c.decodeIfPresent(Bool.self, forKey: .autoSwitchConversation) ?? defaults.autoSwitchConversation
        autoPopOnUrgent = try c.decodeIfPresent(Bool.self, forKey: .autoPopOnUrgent) ?? defaults.autoPopOnUrgent
        autoStart = try c.decodeIfPresent(Bool.self, forKey: .autoStart) ?? defaults.autoStart
        visible = try c.decodeIfPresent(Bool.self, forKey: .visible) ?? defaults.visible
        windowLevelMode = try c.decodeIfPresent(String.self, forKey: .windowLevelMode) ?? defaults.windowLevelMode
        port = try c.decodeIfPresent(Int.self, forKey: .port) ?? defaults.port
    }
}

func normalizeSkinId(_ id: String) -> String {
    let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed == "builtin:pixel-cat" || trimmed == "builtin:pixel-shiba" {
        return "builtin:pixel-ghost"
    }
    return trimmed
}

enum AppPaths {
    static let supportDir: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = base.appendingPathComponent("DeskPet", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    static let skinsDir: URL = {
        let dir = supportDir.appendingPathComponent("skins", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    static let configURL = supportDir.appendingPathComponent("config.json")
    static let tokenURL = supportDir.appendingPathComponent("bridge-token")
    static let tasksURL = supportDir.appendingPathComponent("tasks-state.json")
    static let advisorsURL = supportDir.appendingPathComponent("advisor-state.json")
    static let dismissedURL = supportDir.appendingPathComponent("dismissed-state.json")
    static let antigravityRoot = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".gemini/antigravity", isDirectory: true)
}

func loadDismissedMap() -> [String: TimeInterval] {
    guard let data = try? Data(contentsOf: AppPaths.dismissedURL),
          let raw = try? JSONDecoder().decode([String: TimeInterval].self, from: data) else {
        return [:]
    }
    let cutoff = Date().timeIntervalSince1970 - 14 * 86400
    return raw.filter { $0.value > cutoff }
}

func saveDismissedMap(_ map: [String: TimeInterval]) {
    let cutoff = Date().timeIntervalSince1970 - 14 * 86400
    let pruned = map.filter { $0.value > cutoff }
    if let data = try? JSONEncoder().encode(pruned) {
        try? data.write(to: AppPaths.dismissedURL, options: .atomic)
    }
}

func loadOrCreateToken() -> String {
    if let existing = try? String(contentsOf: AppPaths.tokenURL, encoding: .utf8)
        .trimmingCharacters(in: .whitespacesAndNewlines),
       existing.count >= 16 {
        return existing
    }
    var bytes = [UInt8](repeating: 0, count: 24)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    let token = bytes.map { String(format: "%02x", $0) }.joined()
    try? token.write(to: AppPaths.tokenURL, atomically: true, encoding: .utf8)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: AppPaths.tokenURL.path)
    return token
}

func loadConfig() -> PetConfig {
    guard let data = try? Data(contentsOf: AppPaths.configURL),
          var cfg = try? JSONDecoder().decode(PetConfig.self, from: data) else {
        return PetConfig()
    }
    let migrated = normalizeSkinId(cfg.skin)
    if migrated != cfg.skin {
        cfg.skin = migrated
        saveConfig(cfg)
    }
    return cfg
}

func saveConfig(_ cfg: PetConfig) {
    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted, .sortedKeys]
    if let data = try? enc.encode(cfg) {
        try? data.write(to: AppPaths.configURL, options: .atomic)
    }
}

func loadSavedTasks() -> [String: TaskRecord] {
    guard let data = try? Data(contentsOf: AppPaths.tasksURL) else { return [:] }
    let dec = JSONDecoder()
    dec.dateDecodingStrategy = .secondsSince1970
    guard let list = try? dec.decode([TaskRecord].self, from: data) else { return [:] }
    let now = Date()
    var map: [String: TaskRecord] = [:]
    for t in list where t.state != .idle {
        let age = now.timeIntervalSince(t.updatedAt)
        if t.state == .background && age > 259200 { continue }
        if t.state == .running && age > 7200 { continue }
        if t.state == .ready && age > 14400 { continue }
        if (t.state == .needs_input || t.state == .error) && age > 86400 { continue }
        map[t.conversationId] = t
    }
    return map
}

func saveTasks(_ tasks: [String: TaskRecord]) {
    let enc = JSONEncoder()
    enc.dateEncodingStrategy = .secondsSince1970
    let active = Array(tasks.values.filter { $0.state != .idle })
    if let data = try? enc.encode(active) {
        try? data.write(to: AppPaths.tasksURL, options: .atomic)
    }
}

struct AdvisorSnapshot: Codable, Equatable {
    var conversationId: String
    var isBtw: Bool
    var ctxTokens: Int
    var maxCtxTokens: Int
    var cacheRate: Double
    var currentModel: String
    var currentTier: String
    var recTier: String
    var recLabel: String
    var tierDiff: Int
    var severity: String
    var summaryTip: String
    var updatedAt: Date
}

func loadSavedAdvisors() -> [String: AdvisorSnapshot] {
    guard let data = try? Data(contentsOf: AppPaths.advisorsURL) else { return [:] }
    let dec = JSONDecoder()
    dec.dateDecodingStrategy = .secondsSince1970
    guard let list = try? dec.decode([AdvisorSnapshot].self, from: data) else { return [:] }
    let cutoff = Date().timeIntervalSince1970 - 72 * 3600
    var map: [String: AdvisorSnapshot] = [:]
    for item in list where item.updatedAt.timeIntervalSince1970 > cutoff && item.ctxTokens > 0 {
        map[item.conversationId] = item
    }
    return map
}

func saveAdvisors(_ map: [String: AdvisorSnapshot]) {
    let cutoff = Date().timeIntervalSince1970 - 72 * 3600
    let pruned = map.values
        .filter { $0.updatedAt.timeIntervalSince1970 > cutoff && $0.ctxTokens > 0 }
        .sorted { $0.updatedAt > $1.updatedAt }
    let capped = Array(pruned.prefix(40))
    let enc = JSONEncoder()
    enc.dateEncodingStrategy = .secondsSince1970
    if let data = try? enc.encode(capped) {
        try? data.write(to: AppPaths.advisorsURL, options: .atomic)
    }
}

func formatCtxTokens(_ tokens: Int) -> String {
    if tokens >= 1_000_000 {
        return String(format: "%.2fM", Double(tokens) / 1_000_000.0)
    }
    if tokens >= 10_000 {
        return "\(Int(round(Double(tokens) / 1000.0)))K"
    }
    if tokens >= 1000 {
        return String(format: "%.1fK", Double(tokens) / 1000.0)
    }
    return "\(tokens)"
}

func ctxBadgeColor(_ tokens: Int) -> NSColor {
    if tokens >= 300_000 {
        return NSColor(calibratedRed: 0.96, green: 0.34, blue: 0.36, alpha: 1.0)
    }
    if tokens >= 200_000 {
        return NSColor(calibratedRed: 0.98, green: 0.62, blue: 0.16, alpha: 1.0)
    }
    if tokens >= 150_000 {
        return NSColor(calibratedRed: 0.95, green: 0.78, blue: 0.25, alpha: 1.0)
    }
    return NSColor(calibratedRed: 0.40, green: 0.80, blue: 0.78, alpha: 1.0)
}

func advisorSeverityColor(_ severity: String) -> NSColor {
    switch severity {
    case "crit":
        return NSColor(calibratedRed: 0.96, green: 0.34, blue: 0.36, alpha: 1.0)
    case "warn":
        return NSColor(calibratedRed: 0.98, green: 0.62, blue: 0.16, alpha: 1.0)
    case "info":
        return NSColor(calibratedRed: 0.42, green: 0.78, blue: 0.96, alpha: 1.0)
    default:
        return NSColor(calibratedRed: 0.40, green: 0.80, blue: 0.78, alpha: 1.0)
    }
}

// MARK: - Task State Model

enum TaskState: String, Codable {
    case needs_input
    case error
    case ready
    case running
    case background
    case idle

    var priority: Int {
        switch self {
        case .needs_input: return 1
        case .error: return 2
        case .ready: return 3
        case .running: return 4
        case .background: return 5
        case .idle: return 6
        }
    }

    var isAlert: Bool {
        self == .needs_input || self == .error || self == .ready
    }

    var isActiveWork: Bool {
        self == .running || self == .background
    }

    var shortLabel: String {
        switch self {
        case .needs_input: return "待确认"
        case .error: return "报错"
        case .ready: return "已完成"
        case .running: return "运行中"
        case .background: return "挂起"
        case .idle: return "待机"
        }
    }

    var accentColor: NSColor {
        switch self {
        case .needs_input: return NSColor(calibratedRed: 0.98, green: 0.65, blue: 0.12, alpha: 1.0)
        case .error: return NSColor(calibratedRed: 0.96, green: 0.32, blue: 0.34, alpha: 1.0)
        case .ready: return NSColor(calibratedRed: 0.16, green: 0.80, blue: 0.52, alpha: 1.0)
        case .running: return NSColor(calibratedRed: 0.28, green: 0.74, blue: 0.98, alpha: 1.0)
        case .background: return NSColor(calibratedRed: 0.56, green: 0.58, blue: 0.98, alpha: 1.0)
        case .idle: return NSColor(calibratedWhite: 0.65, alpha: 1.0)
        }
    }
}

struct TaskRecord: Codable {
    var conversationId: String
    var project: String
    var title: String
    var titleIsReal: Bool?
    var state: TaskState
    var detail: String
    var isSubagent: Bool
    var isBtw: Bool?
    var parentId: String?
    var parentTitle: String?
    var updatedAt: Date
    var unreadAlert: Bool

    var isBtwThread: Bool { isBtw == true }

    var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if !project.isEmpty { return project }
        return "对话 \(String(conversationId.prefix(8)))"
    }
}

// MARK: - Antigravity Local Truth Reconciler (Read-Only)

struct MainAnnInfo {
    let cid: String
    let title: String
    let lastUserViewTime: TimeInterval
    let archived: Bool
}

struct BtwAnnInfo {
    let cid: String
    let title: String
    let parentId: String
    let parentTitle: String
    let parentArchived: Bool
}

struct DbRowInfo {
    let cid: String
    let title: String
    let parentId: String
    let status: String
    let notFullyIdle: Bool
    let killed: Bool
    let lastModifiedTime: TimeInterval
    let project: String
}

private func parseSQLiteTimestamp(_ raw: String) -> TimeInterval {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return 0 }
    if let numeric = Double(trimmed), numeric > 0 {
        return numeric > 1e12 ? numeric / 1000.0 : numeric
    }
    var iso = trimmed.replacingOccurrences(of: " ", with: "T")
    if iso.hasSuffix("+00:00") {
        iso = String(iso.dropLast(6)) + "Z"
    }
    let fmtFrac = ISO8601DateFormatter()
    fmtFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let dt = fmtFrac.date(from: iso) { return dt.timeIntervalSince1970 }
    let fmt = ISO8601DateFormatter()
    fmt.formatOptions = [.withInternetDateTime]
    if let dt = fmt.date(from: iso) { return dt.timeIntervalSince1970 }
    return 0
}

struct TranscriptTailInfo {
    let mtime: TimeInterval
    let isSystemSubagent: Bool
    let pendingToolName: String
    let pendingQuestion: String
    let lastStepStatus: Int32?
    let lastType: String
    let lastHasToolCalls: Bool
    let firstUserPrompt: String
    let ctxTokens: Int
    let cacheRate: Double
    let modelSlug: String
}

struct LocalTruthSnapshot {
    let mainAnns: [String: MainAnnInfo]
    let btwAnns: [String: BtwAnnInfo]
    let dbRows: [String: DbRowInfo]
    let brainIds: Set<String>
}

enum LocalTruthScanner {
    private struct FileStamp: Equatable {
        let mtimeSec: Int
        let mtimeNsec: Int
        let size: Int64
    }

    private struct CachedAnnEntry {
        let stamp: FileStamp
        let main: MainAnnInfo
        let btws: [BtwAnnInfo]
    }

    private struct CachedTranscriptEntry {
        let stamp: FileStamp
        let info: TranscriptTailInfo
        let stepDbStamp: FileStamp?
        let stepWalStamp: FileStamp?
    }

    private static let cacheLock = NSLock()
    private static var annCache: [String: CachedAnnEntry] = [:]
    private static var dbCacheDbStamp: FileStamp? = nil
    private static var dbCacheWalStamp: FileStamp? = nil
    private static var dbCacheRows: [String: DbRowInfo] = [:]
    private static var brainDirStamp: FileStamp? = nil
    private static var brainIdsCache: Set<String> = []
    private static var transcriptCache: [String: CachedTranscriptEntry] = [:]

    private static let titleRegex = try! NSRegularExpression(pattern: #"(?:^|\s)title:"((?:[^"\\]|\\.)*)""#)
    private static let viewRegex = try! NSRegularExpression(pattern: #"last_user_view_time:\{seconds:(\d+)"#)
    private static let archivedRegex = try! NSRegularExpression(pattern: #"(?:^|\s)archived:\s*true(?:\s|$)"#)
    private static let sideIdRegex = try! NSRegularExpression(pattern: #"side_question_cascade_ids:"([^"]+)""#)
    private static let sideTitleRegex = try! NSRegularExpression(pattern: #"side_question_titles:\{key:"([^"]+)"\s+value:"((?:[^"\\]|\\.)*)"\}"#)

    private static func statStamp(_ path: String) -> FileStamp? {
        var st = Darwin.stat()
        guard stat(path, &st) == 0 else { return nil }
        return FileStamp(
            mtimeSec: st.st_mtimespec.tv_sec,
            mtimeNsec: st.st_mtimespec.tv_nsec,
            size: Int64(st.st_size)
        )
    }

    private static func unescapePbtxt(_ s: String) -> String {
        return s.replacingOccurrences(of: "\\\"", with: "\"")
            .replacingOccurrences(of: "\\\\", with: "\\")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func extractWorkspaceProject(_ raw: String) -> String {
        guard !raw.isEmpty else { return "" }
        // Fast path for typical JSON array ["file:///path/to/Project"] without JSONSerialization overhead
        if raw.hasPrefix("[\"") {
            let start = raw.index(raw.startIndex, offsetBy: 2)
            if let end = raw[start...].firstIndex(of: "\"") {
                var first = String(raw[start..<end])
                if first.hasPrefix("file://") {
                    first = String(first.dropFirst(7))
                }
                let cleaned = first.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                if !cleaned.isEmpty {
                    return (cleaned as NSString).lastPathComponent
                }
            }
        }
        guard let data = raw.data(using: .utf8),
              let arr = (try? JSONSerialization.jsonObject(with: data)) as? [String],
              let first = arr.first else { return "" }
        let cleaned = first.replacingOccurrences(of: "file://", with: "")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if cleaned.isEmpty { return "" }
        return (cleaned as NSString).lastPathComponent
    }

    private static func truncate(_ s: String, maxLen: Int) -> String {
        let clean = s.replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.count <= maxLen { return clean }
        return String(clean.prefix(maxLen)) + "…"
    }

    static func scanSnapshot() -> LocalTruthSnapshot {
        return autoreleasepool {
            let fm = FileManager.default
            let annDir = AppPaths.antigravityRoot.appendingPathComponent("annotations", isDirectory: true)
            let dbURL = AppPaths.antigravityRoot.appendingPathComponent("conversation_summaries.db")
            let brainDir = AppPaths.antigravityRoot.appendingPathComponent("brain", isDirectory: true)

            var mainAnns: [String: MainAnnInfo] = [:]
            var btwAnns: [String: BtwAnnInfo] = [:]

            if let files = try? fm.contentsOfDirectory(atPath: annDir.path) {
                var seenFiles = Set<String>()
                seenFiles.reserveCapacity(files.count)

                for f in files where f.hasSuffix(".pbtxt") {
                    seenFiles.insert(f)
                    let fullPath = annDir.path + "/" + f
                    guard let stamp = statStamp(fullPath) else { continue }

                    cacheLock.lock()
                    let cached = annCache[f]
                    cacheLock.unlock()

                    if let c = cached, c.stamp == stamp {
                        mainAnns[c.main.cid] = c.main
                        for b in c.btws { btwAnns[b.cid] = b }
                        continue
                    }

                    autoreleasepool {
                        let cid = String(f.dropLast(6))
                        guard let txt = try? String(contentsOfFile: fullPath, encoding: .utf8) else { return }
                        let nsTxt = txt as NSString
                        let fullRange = NSRange(location: 0, length: nsTxt.length)

                        var title = ""
                        if let m = titleRegex.firstMatch(in: txt, range: fullRange), m.range(at: 1).location != NSNotFound {
                            title = unescapePbtxt(nsTxt.substring(with: m.range(at: 1)))
                        }
                        var viewSec: TimeInterval = 0
                        if let m = viewRegex.firstMatch(in: txt, range: fullRange), m.range(at: 1).location != NSNotFound {
                            viewSec = TimeInterval(nsTxt.substring(with: m.range(at: 1))) ?? 0
                        }
                        let archived = archivedRegex.firstMatch(in: txt, range: fullRange) != nil
                        let mainInfo = MainAnnInfo(cid: cid, title: title, lastUserViewTime: viewSec, archived: archived)

                        var parsedBtws: [BtwAnnInfo] = []
                        if txt.contains("side_question_cascade_ids") {
                            var titleMap: [String: String] = [:]
                            for m in sideTitleRegex.matches(in: txt, range: fullRange) {
                                if m.range(at: 1).location != NSNotFound && m.range(at: 2).location != NSNotFound {
                                    let k = nsTxt.substring(with: m.range(at: 1))
                                    let v = unescapePbtxt(nsTxt.substring(with: m.range(at: 2)))
                                    titleMap[k] = v
                                }
                            }
                            for m in sideIdRegex.matches(in: txt, range: fullRange) {
                                if m.range(at: 1).location != NSNotFound {
                                    let bcid = nsTxt.substring(with: m.range(at: 1))
                                    parsedBtws.append(BtwAnnInfo(
                                        cid: bcid,
                                        title: titleMap[bcid] ?? "",
                                        parentId: cid,
                                        parentTitle: title,
                                        parentArchived: archived
                                    ))
                                }
                            }
                        }

                        mainAnns[cid] = mainInfo
                        for b in parsedBtws { btwAnns[b.cid] = b }

                        cacheLock.lock()
                        annCache[f] = CachedAnnEntry(stamp: stamp, main: mainInfo, btws: parsedBtws)
                        cacheLock.unlock()
                    }
                }

                // Prune deleted .pbtxt entries from cache
                cacheLock.lock()
                if annCache.count > seenFiles.count {
                    for k in Array(annCache.keys) where !seenFiles.contains(k) {
                        annCache.removeValue(forKey: k)
                    }
                }
                cacheLock.unlock()
            }

            // Read-only SQLite scan of conversation_summaries.db (skipped completely when DB + WAL stamps are unchanged)
            let dbPath = dbURL.path
            let curDbStamp = statStamp(dbPath)
            let curWalStamp = statStamp(dbPath + "-wal")
            var dbRows: [String: DbRowInfo] = [:]

            cacheLock.lock()
            let dbCacheValid = (curDbStamp != nil && curDbStamp == dbCacheDbStamp && curWalStamp == dbCacheWalStamp)
            if dbCacheValid {
                dbRows = dbCacheRows
            }
            cacheLock.unlock()

            if !dbCacheValid && curDbStamp != nil {
                var freshRows: [String: DbRowInfo] = [:]
                var db: OpaquePointer? = nil
                if sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX, nil) == SQLITE_OK, let handle = db {
                    sqlite3_busy_timeout(handle, 100)
                    let sql = "SELECT conversation_id, title, parent_conversation_id, status, not_fully_idle, workspace_uris, last_modified_time, killed FROM conversation_summaries"
                    var stmt: OpaquePointer? = nil
                    if sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let s = stmt {
                        while sqlite3_step(s) == SQLITE_ROW {
                            func colStr(_ idx: Int32) -> String {
                                guard let ptr = sqlite3_column_text(s, idx) else { return "" }
                                return String(cString: ptr)
                            }
                            let cid = colStr(0)
                            if cid.isEmpty { continue }
                            let title = colStr(1).trimmingCharacters(in: .whitespacesAndNewlines)
                            let parentId = colStr(2).trimmingCharacters(in: .whitespacesAndNewlines)
                            let status = colStr(3)
                            let nfi = sqlite3_column_int(s, 4) != 0
                            let proj = extractWorkspaceProject(colStr(5))
                            let lastMod = parseSQLiteTimestamp(colStr(6))
                            let killed = sqlite3_column_int(s, 7) != 0
                            freshRows[cid] = DbRowInfo(
                                cid: cid,
                                title: title,
                                parentId: parentId,
                                status: status,
                                notFullyIdle: nfi,
                                killed: killed,
                                lastModifiedTime: lastMod,
                                project: proj
                            )
                        }
                        sqlite3_finalize(s)
                    }
                    sqlite3_close(handle)
                }
                dbRows = freshRows
                cacheLock.lock()
                dbCacheDbStamp = curDbStamp
                dbCacheWalStamp = curWalStamp
                dbCacheRows = freshRows
                cacheLock.unlock()
            }

            // Brain directory listing cached by directory mtime/size
            let curBrainStamp = statStamp(brainDir.path)
            var brainIds = Set<String>()
            cacheLock.lock()
            let brainCacheValid = (curBrainStamp != nil && curBrainStamp == brainDirStamp)
            if brainCacheValid {
                brainIds = brainIdsCache
            }
            cacheLock.unlock()

            if !brainCacheValid {
                if let dirs = try? fm.contentsOfDirectory(atPath: brainDir.path) {
                    brainIds.reserveCapacity(dirs.count)
                    for d in dirs where !d.hasPrefix(".") {
                        brainIds.insert(d)
                    }
                }
                cacheLock.lock()
                brainDirStamp = curBrainStamp
                brainIdsCache = brainIds
                cacheLock.unlock()
            }

            return LocalTruthSnapshot(mainAnns: mainAnns, btwAnns: btwAnns, dbRows: dbRows, brainIds: brainIds)
        }
    }

    static func inspectTranscript(cid: String, maxAgeSeconds: TimeInterval) -> TranscriptTailInfo? {
        let tp = AppPaths.antigravityRoot
            .appendingPathComponent("brain/\(cid)/.system_generated/logs/transcript.jsonl")
        let tpPath = tp.path
        guard let stamp = statStamp(tpPath) else {
            cacheLock.lock()
            transcriptCache.removeValue(forKey: cid)
            cacheLock.unlock()
            return nil
        }

        let mtime = Double(stamp.mtimeSec) + Double(stamp.mtimeNsec) / 1_000_000_000.0
        let now = Date().timeIntervalSince1970
        if maxAgeSeconds > 0 && (now - mtime) > maxAgeSeconds {
            cacheLock.lock()
            transcriptCache.removeValue(forKey: cid)
            cacheLock.unlock()
            return nil
        }

        cacheLock.lock()
        let cached = transcriptCache[cid]
        cacheLock.unlock()

        if let c = cached, c.stamp == stamp {
            if c.info.pendingToolName.isEmpty {
                return c.info
            }
            // Pending prompt exists: only re-query per-conversation steps DB if its DB/WAL stamp changed
            let convDbPath = AppPaths.antigravityRoot.appendingPathComponent("conversations/\(cid).db").path
            let sDbStamp = statStamp(convDbPath)
            let sWalStamp = statStamp(convDbPath + "-wal")
            if sDbStamp == c.stepDbStamp && sWalStamp == c.stepWalStamp {
                return c.info
            }
            let updatedStatus = readLastStepStatus(cid: cid)
            let refreshed = TranscriptTailInfo(
                mtime: c.info.mtime,
                isSystemSubagent: c.info.isSystemSubagent,
                pendingToolName: c.info.pendingToolName,
                pendingQuestion: c.info.pendingQuestion,
                lastStepStatus: updatedStatus,
                lastType: c.info.lastType,
                lastHasToolCalls: c.info.lastHasToolCalls,
                firstUserPrompt: c.info.firstUserPrompt,
                ctxTokens: c.info.ctxTokens,
                cacheRate: c.info.cacheRate,
                modelSlug: c.info.modelSlug
            )
            cacheLock.lock()
            transcriptCache[cid] = CachedTranscriptEntry(
                stamp: stamp,
                info: refreshed,
                stepDbStamp: sDbStamp,
                stepWalStamp: sWalStamp
            )
            cacheLock.unlock()
            return refreshed
        }

        return autoreleasepool {
            guard let fh = try? FileHandle(forReadingFrom: tp) else { return nil }
            defer { try? fh.close() }

            // Read head (first 4KB) to inspect line 0 origin
            let headData = fh.readData(ofLength: 4096)
            let headStr = String(data: headData, encoding: .utf8) ?? ""
            let firstLine = headStr.components(separatedBy: "\n").first ?? ""
            var isSystemSubagent = false
            var firstUserPrompt = ""
            if let d = firstLine.data(using: .utf8),
               let obj = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] {
                let src = (obj["source"] as? String) ?? ""
                let typ = (obj["type"] as? String) ?? ""
                if src == "SYSTEM" || typ == "SYSTEM_MESSAGE" {
                    isSystemSubagent = true
                } else if src == "USER_EXPLICIT" || typ == "USER_INPUT" {
                    var content = (obj["content"] as? String) ?? ""
                    if let r1 = content.range(of: "<USER_REQUEST>"), let r2 = content.range(of: "</USER_REQUEST>") {
                        content = String(content[r1.upperBound..<r2.lowerBound])
                    }
                    firstUserPrompt = truncate(content, maxLen: 48)
                }
            } else {
                if firstLine.contains("\"source\":\"SYSTEM\"") || firstLine.contains("\"type\":\"SYSTEM_MESSAGE\"") {
                    isSystemSubagent = true
                }
            }

            // Seek near end (last 32KB) to inspect last JSON line cleanly in O(1)
            let fileSize = UInt64(max(0, stamp.size))
            let tailLen: UInt64 = 32768
            let offset: UInt64 = fileSize > tailLen ? (fileSize - tailLen) : 0
            try? fh.seek(toOffset: offset)
            let tailData = (try? fh.readToEnd()) ?? Data()
            let tailStr = String(data: tailData, encoding: .utf8) ?? ""
            let tailLines = tailStr.components(separatedBy: "\n").reversed()

            var lastObj: [String: Any]? = nil
            var latestCtxTokens = 0
            var latestCacheRate = 0.0
            var latestModelSlug = ""
            var foundUsage = false
            for rawLine in tailLines {
                let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty || !trimmed.hasPrefix("{") { continue }
                if let ld = trimmed.data(using: .utf8),
                   let obj = (try? JSONSerialization.jsonObject(with: ld)) as? [String: Any] {
                    if lastObj == nil {
                        lastObj = obj
                    }
                    if !foundUsage && (obj["type"] as? String) == "PLANNER_RESPONSE" {
                        let inTok = (obj["input_tokens"] as? NSNumber)?.intValue ?? 0
                        let cacheTok = (obj["cache_read_tokens"] as? NSNumber)?.intValue ?? 0
                        let tot = inTok + cacheTok
                        if tot > 0 {
                            latestCtxTokens = tot
                            latestCacheRate = Double(cacheTok) / Double(tot)
                            latestModelSlug = (obj["model"] as? String) ?? ""
                            foundUsage = true
                        }
                    }
                    if lastObj != nil && foundUsage {
                        break
                    }
                }
            }

            let lastType = (lastObj?["type"] as? String) ?? ""
            let toolCalls = (lastObj?["tool_calls"] as? [[String: Any]]) ?? []
            var pendingToolName = ""
            var pendingQuestion = ""

            if lastType == "PLANNER_RESPONSE" && !toolCalls.isEmpty {
                for tc in toolCalls {
                    let rawName = ((tc["name"] as? String) ?? "").lowercased()
                    let base = rawName.components(separatedBy: ":").last?.components(separatedBy: ".").last ?? rawName
                    let args = (tc["args"] as? [String: Any]) ?? [:]
                    if base == "ask_question" {
                        pendingToolName = "ask_question"
                        var qsArray = args["questions"] as? [[String: Any]]
                        if qsArray == nil,
                           let qsStr = args["questions"] as? String,
                           let qsData = qsStr.data(using: .utf8),
                           let parsed = (try? JSONSerialization.jsonObject(with: qsData)) as? [[String: Any]] {
                            qsArray = parsed
                        }
                        if let qs = qsArray,
                           let q = qs.first?["question"] as? String, !q.isEmpty {
                            pendingQuestion = "等待选择 · \(truncate(q, maxLen: 26))"
                        } else {
                            pendingQuestion = "等待你做选择"
                        }
                        break
                    } else if base == "ask_permission" {
                        pendingToolName = "ask_permission"
                        let target = (args["Target"] as? String) ?? (args["Action"] as? String) ?? ""
                        pendingQuestion = target.isEmpty ? "等待权限确认" : "等待权限 · \(truncate(target, maxLen: 22))"
                        break
                    } else if (base == "write_file" || base == "edit_file"),
                              let meta = args["ArtifactMetadata"] as? [String: Any],
                              (meta["RequestFeedback"] as? Bool) == true {
                        pendingToolName = "request_feedback"
                        let path = (args["Path"] as? String) ?? ""
                        let baseFile = path.isEmpty ? "" : (path as NSString).lastPathComponent
                        pendingQuestion = baseFile.isEmpty ? "计划/文档待审阅" : "等待审阅 · \(truncate(baseFile, maxLen: 20))"
                    }
                }
            }

            // Only inspect per-conversation step status when a blocking prompt is present in the transcript tail
            // (9 = WAITING, 6 = CANCELLED/dismissed, 3 = DONE, 2 = RUNNING). Runs strictly on background queue.
            var lastStepStatus: Int32? = nil
            var sDbStamp: FileStamp? = nil
            var sWalStamp: FileStamp? = nil
            if !pendingToolName.isEmpty {
                let convDbPath = AppPaths.antigravityRoot.appendingPathComponent("conversations/\(cid).db").path
                sDbStamp = statStamp(convDbPath)
                sWalStamp = statStamp(convDbPath + "-wal")
                lastStepStatus = readLastStepStatus(cid: cid)
            }

            let info = TranscriptTailInfo(
                mtime: mtime,
                isSystemSubagent: isSystemSubagent,
                pendingToolName: pendingToolName,
                pendingQuestion: pendingQuestion,
                lastStepStatus: lastStepStatus,
                lastType: lastType,
                lastHasToolCalls: !toolCalls.isEmpty,
                firstUserPrompt: firstUserPrompt,
                ctxTokens: latestCtxTokens,
                cacheRate: latestCacheRate,
                modelSlug: latestModelSlug
            )

            cacheLock.lock()
            transcriptCache[cid] = CachedTranscriptEntry(
                stamp: stamp,
                info: info,
                stepDbStamp: sDbStamp,
                stepWalStamp: sWalStamp
            )
            cacheLock.unlock()

            return info
        }
    }

    /// Two-tier strictly read-only query of Antigravity's per-conversation steps DB:
    /// 1) Live WAL read-only when Antigravity holds -shm/-wal open;
    /// 2) Zero-write immutable URI fallback when cleanly checkpointed with no -shm file.
    static func readLastStepStatus(cid: String) -> Int32? {
        let dbURL = AppPaths.antigravityRoot.appendingPathComponent("conversations/\(cid).db")
        let path = dbURL.path
        guard FileManager.default.fileExists(atPath: path) else { return nil }

        func query(_ uri: String, flags: Int32) -> Int32? {
            var db: OpaquePointer? = nil
            guard sqlite3_open_v2(uri, &db, flags, nil) == SQLITE_OK, let handle = db else {
                if let h = db { sqlite3_close(h) }
                return nil
            }
            defer { sqlite3_close(handle) }
            sqlite3_busy_timeout(handle, 60)
            var stmt: OpaquePointer? = nil
            guard sqlite3_prepare_v2(handle, "SELECT status FROM steps ORDER BY idx DESC LIMIT 1", -1, &stmt, nil) == SQLITE_OK,
                  let s = stmt else {
                return nil
            }
            defer { sqlite3_finalize(s) }
            guard sqlite3_step(s) == SQLITE_ROW else { return nil }
            return sqlite3_column_int(s, 0)
        }

        if let st = query(path, flags: SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX) {
            return st
        }
        let encoded = path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? path
        return query("file://\(encoded)?mode=ro&immutable=1", flags: SQLITE_OPEN_READONLY | SQLITE_OPEN_URI | SQLITE_OPEN_NOMUTEX)
    }
}

// MARK: - Animated Image & Custom Skin Engine

struct AnimatedFrame {
    let cgImage: CGImage
    let size: NSSize
    let duration: Double
}

final class AnimatedImage {
    let frames: [AnimatedFrame]
    let totalDuration: Double
    var isMultiFrame: Bool { frames.count > 1 }

    init?(url: URL) {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let count = CGImageSourceGetCount(src)
        guard count > 0 else { return nil }

        var list: [AnimatedFrame] = []
        var total = 0.0
        for i in 0..<count {
            guard let cgImg = CGImageSourceCreateImageAtIndex(src, i, nil) else { continue }
            var delay = 0.1
            if let props = CGImageSourceCopyPropertiesAtIndex(src, i, nil) as? [CFString: Any],
               let gifProps = props[kCGImagePropertyGIFDictionary] as? [CFString: Any] {
                if let unclamped = gifProps[kCGImagePropertyGIFUnclampedDelayTime] as? Double, unclamped > 0.01 {
                    delay = unclamped
                } else if let clamped = gifProps[kCGImagePropertyGIFDelayTime] as? Double, clamped > 0.01 {
                    delay = clamped
                }
            }
            list.append(AnimatedFrame(cgImage: cgImg, size: NSSize(width: cgImg.width, height: cgImg.height), duration: delay))
            total += delay
        }
        guard !list.isEmpty else { return nil }
        self.frames = list
        self.totalDuration = max(total, 0.1)
    }

    func frame(at elapsed: Double) -> AnimatedFrame {
        if frames.count == 1 { return frames[0] }
        let t = elapsed.truncatingRemainder(dividingBy: totalDuration)
        var acc = 0.0
        for f in frames {
            acc += f.duration
            if t <= acc { return f }
        }
        return frames.last!
    }
}

struct SkinDescriptor {
    let id: String
    let displayName: String
    let isBuiltIn: Bool
    let singleImage: AnimatedImage?
    let stateImages: [String: AnimatedImage]

    private func animatedImage(for visualState: String) -> AnimatedImage? {
        if let single = singleImage {
            return single
        }
        let lookupOrder: [String]
        switch visualState {
        case "needs_input": lookupOrder = ["alert", "needs_input", "waiting", "idle"]
        case "error": lookupOrder = ["error", "blocked", "alert", "idle"]
        case "ready": lookupOrder = ["done", "ready", "happy", "idle"]
        case "running", "background": lookupOrder = ["working", "running", "idle"]
        case "sleep": lookupOrder = ["sleep", "idle"]
        default: lookupOrder = ["idle"]
        }
        for key in lookupOrder {
            if let anim = stateImages[key] {
                return anim
            }
        }
        return stateImages.values.first
    }

    func frame(for visualState: String, elapsed: Double) -> AnimatedFrame? {
        return animatedImage(for: visualState)?.frame(at: elapsed)
    }

    func isAnimated(for visualState: String) -> Bool {
        if isBuiltIn { return true }
        return animatedImage(for: visualState)?.isMultiFrame ?? false
    }
}

final class SkinLibrary {
    static let builtInDefs: [(id: String, name: String)] = [
        ("builtin:pixel-bot", "赛博小机器人"),
        ("builtin:pixel-ghost", "像素幽灵")
    ]
    static let supportedExts: Set<String> = ["png", "gif", "webp", "jpg", "jpeg"]

    private(set) var skins: [SkinDescriptor] = []

    init() {
        reload()
    }

    func reload() {
        var list: [SkinDescriptor] = SkinLibrary.builtInDefs.map {
            SkinDescriptor(id: $0.id, displayName: $0.name, isBuiltIn: true, singleImage: nil, stateImages: [:])
        }

        let fm = FileManager.default
        if let items = try? fm.contentsOfDirectory(at: AppPaths.skinsDir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) {
            let sorted = items.sorted { $0.lastPathComponent.localizedCaseInsensitiveCompare($1.lastPathComponent) == .orderedAscending }
            for url in sorted {
                let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                if isDir {
                    var pack: [String: AnimatedImage] = [:]
                    if let files = try? fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
                        for file in files {
                            let ext = file.pathExtension.lowercased()
                            guard SkinLibrary.supportedExts.contains(ext) else { continue }
                            let key = file.deletingPathExtension().lastPathComponent.lowercased()
                            if let anim = AnimatedImage(url: file) {
                                pack[key] = anim
                            }
                        }
                    }
                    if !pack.isEmpty {
                        let name = url.lastPathComponent
                        list.append(SkinDescriptor(id: "custom:\(name)", displayName: "\(name) (多状态包)", isBuiltIn: false, singleImage: nil, stateImages: pack))
                    }
                } else {
                    let ext = url.pathExtension.lowercased()
                    guard SkinLibrary.supportedExts.contains(ext) else { continue }
                    if let anim = AnimatedImage(url: url) {
                        let stem = url.deletingPathExtension().lastPathComponent
                        let tag = ext == "gif" ? " (GIF)" : ""
                        list.append(SkinDescriptor(id: "custom:\(stem)", displayName: "\(stem)\(tag)", isBuiltIn: false, singleImage: anim, stateImages: [:]))
                    }
                }
            }
        }
        skins = list
    }

    func resolve(_ id: String) -> SkinDescriptor {
        if let match = skins.first(where: { $0.id == id }) {
            return match
        }
        return skins.first(where: { $0.id == "builtin:pixel-bot" }) ?? skins[0]
    }
}

// MARK: - Built-in Crisp Pixel Art Renderer (16x16)

enum PixelPetRenderer {
    static func drawBuiltIn(skinId: String, state: String, tick: Double, in rect: NSRect) {
        let gridSize = 16
        let cell = floor(min(rect.width, rect.height) / CGFloat(gridSize))
        let total = cell * CGFloat(gridSize)
        let ox = floor(rect.midX - total / 2.0)
        let oy = floor(rect.minY + (rect.height - total) / 2.0)

        let blink = (Int(tick * 1.5) % 19 == 0) && state != "needs_input" && state != "error"
        let isSleep = (state == "sleep")

        let palette: [Character: NSColor]
        let rows: [String]

        switch skinId {
        case "builtin:pixel-ghost":
            let eyeC = eyeColor(for: state, defaultColor: NSColor(calibratedRed: 0.18, green: 0.18, blue: 0.32, alpha: 1.0))
            palette = [
                "K": NSColor(calibratedRed: 0.26, green: 0.24, blue: 0.42, alpha: 1.0),
                "W": NSColor(calibratedRed: 0.95, green: 0.96, blue: 1.0, alpha: 0.96),
                "L": NSColor(calibratedRed: 0.84, green: 0.85, blue: 0.98, alpha: 0.95),
                "P": NSColor(calibratedRed: 0.99, green: 0.68, blue: 0.78, alpha: 0.95),
                "E": eyeC
            ]
            rows = [
                "................",
                ".....KKKKKK.....",
                "...KKWWWWWWKK...",
                "..KWWWWWWWWWWK..",
                ".KWWWWWWWWWWWWK.",
                ".KWWWEWWWWWEWWK.",
                ".KWWWEWWWWWEWWK.",
                ".KWWPWWWWWWPWWK.",
                ".KWWWWWWWWWWWWK.",
                ".KLWWWWWWWWWWLK.",
                ".KLWWWWWWWWWWLK.",
                ".KLLWWWWWWWWLLK.",
                ".KLLWLLWWLLWLLK.",
                ".KLK.KLKKLK.KLK.",
                "..K...K..K...K..",
                "................"
            ]
        default: // builtin:pixel-bot
            let led = eyeColor(for: state, defaultColor: NSColor(calibratedRed: 0.28, green: 0.88, blue: 1.0, alpha: 1.0))
            palette = [
                "K": NSColor(calibratedRed: 0.13, green: 0.16, blue: 0.22, alpha: 1.0),
                "S": NSColor(calibratedRed: 0.74, green: 0.80, blue: 0.88, alpha: 1.0),
                "H": NSColor(calibratedRed: 0.90, green: 0.94, blue: 0.98, alpha: 1.0),
                "D": NSColor(calibratedRed: 0.20, green: 0.25, blue: 0.34, alpha: 1.0),
                "E": led,
                "A": state == "needs_input" ? NSColor(calibratedRed: 1.0, green: 0.68, blue: 0.12, alpha: 1.0)
                    : (state == "error" ? NSColor(calibratedRed: 1.0, green: 0.32, blue: 0.35, alpha: 1.0)
                    : (state == "ready" ? NSColor(calibratedRed: 0.22, green: 0.92, blue: 0.56, alpha: 1.0) : led))
            ]
            rows = [
                ".......AA.......",
                ".......KK.......",
                "...KKKKKKKKKK...",
                "..KHHHHHHHHHHK..",
                ".KHDDDDDDDDDDHK.",
                ".KHDEEDDDDEEDHK.",
                ".KHDEEDDDDEEDHK.",
                ".KHDDDDDDDDDDHK.",
                "..KSSSSSSSSSSK..",
                "...KKKKKKKKKK...",
                "..KSSHHAAHHSSK..",
                ".KSSSHHHHHHSSSK.",
                ".KSSKSSSSSSKSSK.",
                "..KK.KSSSSK.KK..",
                ".....KSSKSSK....",
                ".....KK..KK....."
            ]
        }

        NSGraphicsContext.saveGraphicsState()
        for (rIdx, row) in rows.enumerated() {
            let y = oy + CGFloat(gridSize - 1 - rIdx) * cell
            for (cIdx, ch) in row.enumerated() {
                if ch == "." { continue }
                var drawChar = ch
                if ch == "E" && (blink || isSleep) {
                    drawChar = (skinId == "builtin:pixel-ghost") ? "L" : "D"
                }
                guard let color = palette[drawChar] else { continue }
                color.setFill()
                let x = ox + CGFloat(cIdx) * cell
                NSRect(x: x, y: y, width: cell + 0.3, height: cell + 0.3).fill()
            }
        }

        // Calm floating micro-indicator above head (static, no frantic blinking)
        let indicator: String?
        let indColor: NSColor
        if state == "needs_input" {
            indicator = "?"
            indColor = TaskState.needs_input.accentColor
        } else if state == "error" {
            indicator = "×"
            indColor = TaskState.error.accentColor
        } else if state == "ready" {
            indicator = "✓"
            indColor = TaskState.ready.accentColor
        } else if state == "background" {
            indicator = "☾"
            indColor = TaskState.background.accentColor
        } else if state == "sleep" {
            indicator = "Zz"
            indColor = NSColor(calibratedWhite: 0.72, alpha: 0.9)
        } else {
            indicator = nil
            indColor = .white
        }

        if let symbol = indicator {
            let badgeW: CGFloat = max(18, cell * 3.8)
            let badgeH: CGFloat = max(16, cell * 3.2)
            let bx = rect.maxX - badgeW - 2
            let by = rect.maxY - badgeH - 2
            let pill = NSBezierPath(roundedRect: NSRect(x: bx, y: by, width: badgeW, height: badgeH), xRadius: badgeH / 2, yRadius: badgeH / 2)
            indColor.setFill()
            pill.fill()
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: max(10, cell * 2.1), weight: .heavy),
                .foregroundColor: NSColor.white
            ]
            let s = NSAttributedString(string: symbol, attributes: attrs)
            let sz = s.size()
            s.draw(at: NSPoint(x: bx + (badgeW - sz.width) / 2, y: by + (badgeH - sz.height) / 2 - 0.5))
        }
        NSGraphicsContext.restoreGraphicsState()
    }

    private static func eyeColor(for state: String, defaultColor: NSColor) -> NSColor {
        switch state {
        case "needs_input": return NSColor(calibratedRed: 1.0, green: 0.65, blue: 0.08, alpha: 1.0)
        case "error": return NSColor(calibratedRed: 1.0, green: 0.25, blue: 0.30, alpha: 1.0)
        case "ready": return NSColor(calibratedRed: 0.12, green: 0.82, blue: 0.48, alpha: 1.0)
        default: return defaultColor
        }
    }
}

// MARK: - Loopback HTTP Server (127.0.0.1 only)

final class LoopbackHTTPServer {
    private var listener: NWListener?
    private let queue = DispatchQueue(label: "local.antigravity.deskpet.http")
    private let token: String
    private let port: UInt16
    private let handler: (_ method: String, _ path: String, _ headers: [String: String], _ body: Data) -> (Int, Data)

    init(port: Int, token: String, handler: @escaping (String, String, [String: String], Data) -> (Int, Data)) {
        self.port = UInt16(clamping: port)
        self.token = token
        self.handler = handler
    }

    func start() {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: port)!)
        do {
            let l = try NWListener(using: params)
            l.newConnectionHandler = { [weak self] conn in
                self?.accept(conn)
            }
            l.start(queue: queue)
            self.listener = l
        } catch {
            NSLog("[DeskPet] Failed to bind 127.0.0.1:%d: %@", port, "\(error)")
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil
    }

    private func accept(_ conn: NWConnection) {
        conn.start(queue: queue)
        receiveLoop(conn: conn, buffer: Data())
    }

    private func receiveLoop(conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self = self else { conn.cancel(); return }
            var acc = buffer
            if let d = data { acc.append(d) }

            let sep = Data("\r\n\r\n".utf8)
            if let range = acc.range(of: sep) {
                let headerData = acc[..<range.lowerBound]
                let bodyStart = range.upperBound
                let headerText = String(data: headerData, encoding: .utf8) ?? ""
                let lines = headerText.components(separatedBy: "\r\n")
                let reqParts = (lines.first ?? "").split(separator: " ")
                let method = reqParts.count > 0 ? String(reqParts[0]) : "GET"
                let path = reqParts.count > 1 ? String(reqParts[1]) : "/"

                var headers: [String: String] = [:]
                for line in lines.dropFirst() {
                    if let idx = line.firstIndex(of: ":") {
                        let k = line[..<idx].trimmingCharacters(in: .whitespaces).lowercased()
                        let v = line[line.index(after: idx)...].trimmingCharacters(in: .whitespaces)
                        headers[k] = v
                    }
                }
                let contentLen = Int(headers["content-length"] ?? "0") ?? 0
                let currentBodyCount = acc.count - bodyStart
                if currentBodyCount >= contentLen || isComplete || error != nil {
                    let bodyData = contentLen > 0 ? acc[bodyStart..<min(acc.count, bodyStart + contentLen)] : Data()
                    let (status, respBody) = self.dispatchAuthorized(method: method, path: path, headers: headers, body: Data(bodyData))
                    self.sendResponse(conn: conn, status: status, body: respBody)
                    return
                }
            }

            if isComplete || error != nil || acc.count > 512_000 {
                self.sendResponse(conn: conn, status: 400, body: Data("{\"ok\":false}".utf8))
                return
            }
            self.receiveLoop(conn: conn, buffer: acc)
        }
    }

    private func dispatchAuthorized(method: String, path: String, headers: [String: String], body: Data) -> (Int, Data) {
        if method == "GET" && path == "/health" {
            return (200, Data("{\"ok\":true}".utf8))
        }
        if method == "POST" {
            let supplied = headers["x-deskpet-token"] ?? ""
            if supplied != token {
                return (403, Data("{\"ok\":false,\"error\":\"invalid token\"}".utf8))
            }
        }
        return handler(method, path, headers, body)
    }

    private func sendResponse(conn: NWConnection, status: Int, body: Data) {
        let reason: String
        switch status {
        case 200: reason = "OK"
        case 400: reason = "Bad Request"
        case 403: reason = "Forbidden"
        case 404: reason = "Not Found"
        default: reason = "Error"
        }
        let header = "HTTP/1.1 \(status) \(reason)\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        var payload = Data(header.utf8)
        payload.append(body)
        conn.send(content: payload, completion: .contentProcessed { _ in
            conn.cancel()
        })
    }
}

// MARK: - Floating Non-Activating Panels

final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

// MARK: - Pet Canvas View

final class PetCanvasView: NSView {
    weak var controller: DeskPetController?
    private var dragStartScreen: NSPoint = .zero
    private var dragStartOrigin: NSPoint = .zero
    private var didDrag = false

    private let haloLayer = CAShapeLayer()
    private let shadowLayer = CAShapeLayer()
    private let spriteLayer = CALayer()
    private let badgeLayer = CALayer()
    private let pillLayer = CALayer()

    private struct VisualKey: Equatable {
        let skinId: String
        let isBuiltIn: Bool
        let visualState: String
        let scaleMilli: Int
        let widthInt: Int
        let heightInt: Int
        let backingScaleMilli: Int
        let isVisible: Bool
    }

    private struct PillKey: Equatable {
        let alerts: Int
        let active: Int
        let running: Int
        let hasNeedsInput: Bool
        let hasError: Bool
        let scaleMilli: Int
        let widthInt: Int
        let badgeHInt: Int
        let backingScaleMilli: Int
    }

    private struct BadgeKey: Equatable {
        let visualState: String
        let isBuiltIn: Bool
        let scaleMilli: Int
        let backingScaleMilli: Int
    }

    private var lastVisualKey: VisualKey?
    private var lastPillKey: PillKey?
    private var lastBadgeKey: BadgeKey?
    private var lastBuiltInBlink: Bool?
    private var lastAnimState: String = ""
    private var lastAnimVisible: Bool = false

    override var isFlipped: Bool { false }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setupLayers()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        setupLayers()
    }

    private func setupLayers() {
        wantsLayer = true
        layerContentsRedrawPolicy = .never
        let root = layer ?? CALayer()
        root.backgroundColor = NSColor.clear.cgColor
        self.layer = root

        haloLayer.actions = ["path": NSNull(), "fillColor": NSNull(), "bounds": NSNull(), "position": NSNull(), "hidden": NSNull()]
        shadowLayer.actions = ["path": NSNull(), "fillColor": NSNull(), "bounds": NSNull(), "position": NSNull()]
        spriteLayer.actions = ["contents": NSNull(), "bounds": NSNull(), "position": NSNull(), "transform": NSNull()]
        badgeLayer.actions = ["contents": NSNull(), "bounds": NSNull(), "position": NSNull(), "hidden": NSNull()]
        pillLayer.actions = ["contents": NSNull(), "bounds": NSNull(), "position": NSNull()]

        spriteLayer.anchorPoint = CGPoint(x: 0.5, y: 0.0)
        spriteLayer.contentsGravity = .resizeAspect
        spriteLayer.magnificationFilter = .trilinear
        spriteLayer.minificationFilter = .trilinear

        badgeLayer.contentsGravity = .resize
        pillLayer.contentsGravity = .resize

        root.addSublayer(haloLayer)
        root.addSublayer(shadowLayer)
        root.addSublayer(spriteLayer)
        root.addSublayer(badgeLayer)
        root.addSublayer(pillLayer)
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        syncVisuals(force: true)
    }

    private func currentBackingScale() -> CGFloat {
        return max(1.0, window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0)
    }

    private func rasterizeCGImage(size: NSSize, backingScale: CGFloat, drawBlock: (NSRect) -> Void) -> CGImage? {
        let pxW = max(1, Int(ceil(size.width * backingScale)))
        let pxH = max(1, Int(ceil(size.height * backingScale)))
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: pxW,
            pixelsHigh: pxH,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else { return nil }
        rep.size = size
        guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = ctx
        ctx.imageInterpolation = .high
        let rect = NSRect(origin: .zero, size: size)
        NSColor.clear.setFill()
        rect.fill()
        drawBlock(rect)
        ctx.flushGraphics()
        NSGraphicsContext.restoreGraphicsState()
        return rep.cgImage
    }

    func syncVisuals(force: Bool = false) {
        guard let ctrl = controller else { return }
        let scale = CGFloat(ctrl.config.scale)
        let visualState = ctrl.effectiveVisualState()
        let skin = ctrl.currentSkin
        let backing = currentBackingScale()
        let isVisible = (window?.isVisible ?? false) && ctrl.config.visible

        let vKey = VisualKey(
            skinId: skin.id,
            isBuiltIn: skin.isBuiltIn,
            visualState: visualState,
            scaleMilli: Int(round(scale * 1000)),
            widthInt: Int(round(bounds.width)),
            heightInt: Int(round(bounds.height)),
            backingScaleMilli: Int(round(backing * 1000)),
            isVisible: isVisible
        )

        let counts = ctrl.summaryCounts()
        let badgeH: CGFloat = ceil(22.0 * scale)
        let pKey = PillKey(
            alerts: counts.alerts,
            active: counts.active,
            running: counts.running,
            hasNeedsInput: counts.hasNeedsInput,
            hasError: counts.hasError,
            scaleMilli: Int(round(scale * 1000)),
            widthInt: Int(round(bounds.width)),
            badgeHInt: Int(badgeH),
            backingScaleMilli: Int(round(backing * 1000))
        )

        let bKey = BadgeKey(
            visualState: visualState,
            isBuiltIn: skin.isBuiltIn,
            scaleMilli: Int(round(scale * 1000)),
            backingScaleMilli: Int(round(backing * 1000))
        )

        let needLayoutOrSprite = force || (vKey != lastVisualKey)
        let needPill = force || (pKey != lastPillKey)
        let needBadge = force || needLayoutOrSprite || (bKey != lastBadgeKey)

        guard needLayoutOrSprite || needPill || needBadge else { return }

        CATransaction.begin()
        CATransaction.setDisableActions(true)

        let petArea = NSRect(x: 6 * scale, y: badgeH + 6 * scale, width: bounds.width - 12 * scale, height: bounds.height - badgeH - 12 * scale)
        let spriteBase = min(petArea.width, petArea.height) * 0.86
        let spriteRect = NSRect(
            x: petArea.midX - spriteBase / 2,
            y: petArea.minY + 3 * scale,
            width: spriteBase,
            height: spriteBase
        )

        if needLayoutOrSprite {
            lastVisualKey = vKey

            // 1) Soft ground shadow (static CAShapeLayer, 0 CPU)
            let shadowW = spriteBase * 0.72
            let shadowH = max(4, 6 * scale)
            let shadowRect = NSRect(x: petArea.midX - shadowW / 2, y: petArea.minY, width: shadowW, height: shadowH)
            shadowLayer.frame = bounds
            shadowLayer.path = CGPath(ellipseIn: shadowRect, transform: nil)
            shadowLayer.fillColor = NSColor(calibratedWhite: 0.0, alpha: 0.22).cgColor

            // 2) Soft warm glow behind pet for alert/ready states (GPU opacity breathing)
            if visualState == "needs_input" || visualState == "error" || visualState == "ready" {
                let haloColor: NSColor
                if visualState == "needs_input" {
                    haloColor = NSColor(calibratedRed: 1.0, green: 0.65, blue: 0.12, alpha: 0.22)
                } else if visualState == "error" {
                    haloColor = NSColor(calibratedRed: 1.0, green: 0.28, blue: 0.30, alpha: 0.24)
                } else {
                    haloColor = NSColor(calibratedRed: 0.18, green: 0.85, blue: 0.52, alpha: 0.20)
                }
                let haloSize = min(petArea.width, petArea.height) * 0.92
                let haloRect = NSRect(
                    x: petArea.midX - haloSize / 2,
                    y: petArea.midY - haloSize / 2,
                    width: haloSize,
                    height: haloSize
                )
                haloLayer.isHidden = false
                haloLayer.frame = bounds
                haloLayer.path = CGPath(ellipseIn: haloRect, transform: nil)
                haloLayer.fillColor = haloColor.cgColor
                if isVisible {
                    let pulse = CABasicAnimation(keyPath: "opacity")
                    pulse.fromValue = 0.72
                    pulse.toValue = 1.0
                    pulse.duration = 2.2
                    pulse.autoreverses = true
                    pulse.repeatCount = .infinity
                    pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                    pulse.preferredFrameRateRange = CAFrameRateRange(minimum: 4, maximum: 8, preferred: 6)
                    haloLayer.add(pulse, forKey: "haloPulse")
                } else {
                    haloLayer.removeAnimation(forKey: "haloPulse")
                }
            } else {
                haloLayer.isHidden = true
                haloLayer.removeAnimation(forKey: "haloPulse")
            }

            // 3) Sprite layer geometry & image contents
            var fitRect = spriteRect
            if skin.isBuiltIn {
                spriteLayer.contentsScale = backing
                let img = rasterizeCGImage(size: spriteRect.size, backingScale: backing) { r in
                    PixelPetRenderer.drawBuiltIn(skinId: skin.id, state: visualState, tick: ctrl.animTime, in: r)
                }
                spriteLayer.contents = img
                lastBuiltInBlink = (Int(ctrl.animTime * 1.5) % 19 == 0) && visualState != "needs_input" && visualState != "error"
            } else if let frame = skin.frame(for: visualState, elapsed: ctrl.animTime) {
                let aspect = frame.size.width > 0 && frame.size.height > 0 ? frame.size.width / frame.size.height : 1.0
                if aspect > 1.0 {
                    let h = spriteRect.width / aspect
                    fitRect = NSRect(x: spriteRect.minX, y: spriteRect.minY + (spriteRect.height - h) / 2, width: spriteRect.width, height: h)
                } else {
                    let w = spriteRect.height * aspect
                    fitRect = NSRect(x: spriteRect.midX - w / 2, y: spriteRect.minY, width: w, height: spriteRect.height)
                }
                spriteLayer.contentsScale = backing
                spriteLayer.contents = frame.cgImage
            } else {
                spriteLayer.contents = nil
            }

            spriteLayer.bounds = CGRect(origin: .zero, size: fitRect.size)
            spriteLayer.position = CGPoint(x: fitRect.midX, y: fitRect.minY)

            // 4) GPU-only calm breathing animation (capped to 4-8 FPS so WindowServer stays ultra-light; 0% DeskPet CPU)
            if isVisible {
                if force || lastAnimState != visualState || !lastAnimVisible || spriteLayer.animation(forKey: "calmBreath") == nil {
                    lastAnimState = visualState
                    lastAnimVisible = true
                    let halfPeriod: Double
                    let ampDy: CGFloat
                    let ampScaleY: CGFloat
                    switch visualState {
                    case "sleep":
                        halfPeriod = 3.5
                        ampDy = 0.5 * scale
                        ampScaleY = 0.015
                    case "running":
                        halfPeriod = 1.75
                        ampDy = 0.9 * scale
                        ampScaleY = 0.015
                    default:
                        halfPeriod = 2.25
                        ampDy = 0.8 * scale
                        ampScaleY = 0.012
                    }

                    let posAnim = CABasicAnimation(keyPath: "position.y")
                    posAnim.fromValue = fitRect.minY - ampDy
                    posAnim.toValue = fitRect.minY + ampDy

                    let scaleAnim = CABasicAnimation(keyPath: "transform.scale.y")
                    scaleAnim.fromValue = 1.0 - ampScaleY
                    scaleAnim.toValue = 1.0 + ampScaleY

                    let group = CAAnimationGroup()
                    group.animations = [posAnim, scaleAnim]
                    group.duration = halfPeriod
                    group.autoreverses = true
                    group.repeatCount = .infinity
                    group.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                    group.preferredFrameRateRange = CAFrameRateRange(minimum: 4, maximum: 8, preferred: 6)
                    spriteLayer.add(group, forKey: "calmBreath")
                }
            } else {
                lastAnimVisible = false
                spriteLayer.removeAnimation(forKey: "calmBreath")
            }
        }

        if needBadge {
            lastBadgeKey = bKey
            if skin.isBuiltIn {
                badgeLayer.isHidden = true
                badgeLayer.contents = nil
            } else {
                updateCustomStateBadgeLayer(state: visualState, in: petArea, spriteRect: spriteRect, scale: scale, backing: backing)
            }
        }

        if needPill {
            lastPillKey = pKey
            updateCountPillLayer(counts: counts, badgeH: badgeH, scale: scale, backing: backing)
        }

        CATransaction.commit()
    }

    /// Lightweight per-frame updater called ONLY when an animated GIF or built-in blinking pixel skin is active.
    func updateAnimatedFrame(elapsed: Double) {
        guard let ctrl = controller else { return }
        let skin = ctrl.currentSkin
        let visualState = ctrl.effectiveVisualState()
        if skin.isBuiltIn {
            let blink = (Int(elapsed * 1.5) % 19 == 0) && visualState != "needs_input" && visualState != "error"
            if blink == lastBuiltInBlink { return }
            lastBuiltInBlink = blink
            let backing = currentBackingScale()
            let size = spriteLayer.bounds.size
            guard size.width > 0, size.height > 0 else { return }
            let img = rasterizeCGImage(size: size, backingScale: backing) { r in
                PixelPetRenderer.drawBuiltIn(skinId: skin.id, state: visualState, tick: elapsed, in: r)
            }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            spriteLayer.contents = img
            CATransaction.commit()
        } else if let frame = skin.frame(for: visualState, elapsed: elapsed) {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            spriteLayer.contents = frame.cgImage
            CATransaction.commit()
        }
    }

    private func updateCustomStateBadgeLayer(state: String, in area: NSRect, spriteRect: NSRect, scale: CGFloat, backing: CGFloat) {
        let symbol: String?
        let color: NSColor
        switch state {
        case "needs_input": symbol = "?"; color = TaskState.needs_input.accentColor
        case "error": symbol = "×"; color = TaskState.error.accentColor
        case "ready": symbol = "✓"; color = TaskState.ready.accentColor
        case "background": symbol = "☾"; color = TaskState.background.accentColor
        case "sleep": symbol = "Zz"; color = NSColor(calibratedWhite: 0.45, alpha: 0.9)
        default: symbol = nil; color = .clear
        }
        guard let sym = symbol else {
            badgeLayer.isHidden = true
            badgeLayer.contents = nil
            return
        }
        let sz = ceil(18.0 * scale)
        let bx = min(area.maxX - sz - 2, spriteRect.maxX + 14 * scale - sz)
        let r = NSRect(x: bx, y: area.maxY - sz - 2, width: sz, height: sz)
        let img = rasterizeCGImage(size: NSSize(width: sz, height: sz), backingScale: backing) { localRect in
            color.setFill()
            NSBezierPath(ovalIn: localRect).fill()
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 10.5 * scale, weight: .heavy),
                .foregroundColor: NSColor.white
            ]
            let s = NSAttributedString(string: sym, attributes: attrs)
            let ts = s.size()
            s.draw(at: NSPoint(x: localRect.midX - ts.width / 2, y: localRect.midY - ts.height / 2 - 0.5))
        }
        badgeLayer.isHidden = false
        badgeLayer.frame = r
        badgeLayer.contentsScale = backing
        badgeLayer.contents = img
    }

    private func updateCountPillLayer(
        counts: (alerts: Int, ready: Int, active: Int, running: Int, hasNeedsInput: Bool, hasError: Bool),
        badgeH: CGFloat,
        scale: CGFloat,
        backing: CGFloat
    ) {
        let pillSize = NSSize(width: max(1, bounds.width), height: badgeH + 4)
        let img = rasterizeCGImage(size: pillSize, backingScale: backing) { localBounds in
            let font = NSFont.systemFont(ofSize: 10.5 * scale, weight: .semibold)
            let dotD: CGFloat = 6.5 * scale
            let gap: CGFloat = 4.5 * scale

            struct Segment {
                let color: NSColor
                let textColor: NSColor
                let text: String
            }
            var segments: [Segment] = []
            if counts.alerts == 0 && counts.active == 0 {
                segments.append(Segment(
                    color: NSColor(calibratedWhite: 0.62, alpha: 1.0),
                    textColor: NSColor.white,
                    text: "待机"
                ))
            } else {
                let alertDotColor: NSColor = counts.alerts > 0
                    ? (counts.hasError && !counts.hasNeedsInput ? TaskState.error.accentColor
                        : (counts.hasNeedsInput ? TaskState.needs_input.accentColor : TaskState.ready.accentColor))
                    : NSColor(calibratedWhite: 0.50, alpha: 0.85)
                let alertTextColor: NSColor = counts.alerts > 0
                    ? NSColor.white
                    : NSColor(calibratedWhite: 0.68, alpha: 1.0)
                segments.append(Segment(color: alertDotColor, textColor: alertTextColor, text: "\(counts.alerts)待处理"))

                let activeDotColor: NSColor = counts.active > 0
                    ? (counts.running > 0 ? TaskState.running.accentColor : TaskState.background.accentColor)
                    : NSColor(calibratedWhite: 0.50, alpha: 0.85)
                let activeTextColor: NSColor = counts.active > 0
                    ? NSColor.white
                    : NSColor(calibratedWhite: 0.68, alpha: 1.0)
                segments.append(Segment(color: activeDotColor, textColor: activeTextColor, text: "\(counts.active)运行"))
            }

            var contentW: CGFloat = 0
            var attrStrings: [NSAttributedString] = []
            var sizes: [NSSize] = []
            for (idx, seg) in segments.enumerated() {
                let a = NSAttributedString(string: seg.text, attributes: [.font: font, .foregroundColor: seg.textColor])
                let sz = a.size()
                attrStrings.append(a)
                sizes.append(sz)
                contentW += dotD + gap + sz.width
                if idx < segments.count - 1 { contentW += 8 * scale }
            }

            let padX: CGFloat = 9 * scale
            let pillW = min(localBounds.width - 4, ceil(contentW + padX * 2))
            let pillRect = NSRect(x: floor((localBounds.width - pillW) / 2), y: 2, width: pillW, height: badgeH)

            let bgColor: NSColor = counts.alerts > 0
                ? NSColor(calibratedRed: 0.14, green: 0.12, blue: 0.10, alpha: 0.92)
                : NSColor(calibratedRed: 0.11, green: 0.13, blue: 0.17, alpha: 0.86)
            let borderColor: NSColor = counts.alerts > 0
                ? (counts.hasNeedsInput ? TaskState.needs_input.accentColor : (counts.hasError ? TaskState.error.accentColor : TaskState.ready.accentColor)).withAlphaComponent(0.75)
                : NSColor(calibratedWhite: 1.0, alpha: 0.16)

            let path = NSBezierPath(roundedRect: pillRect, xRadius: badgeH / 2, yRadius: badgeH / 2)
            bgColor.setFill()
            path.fill()
            borderColor.setStroke()
            path.lineWidth = counts.alerts > 0 ? 1.3 : 0.8
            path.stroke()

            var cx = pillRect.minX + padX
            for (idx, seg) in segments.enumerated() {
                let dotRect = NSRect(x: cx, y: pillRect.midY - dotD / 2, width: dotD, height: dotD)
                seg.color.setFill()
                NSBezierPath(ovalIn: dotRect).fill()
                cx += dotD + gap

                let a = attrStrings[idx]
                let sz = sizes[idx]
                a.draw(at: NSPoint(x: cx, y: pillRect.midY - sz.height / 2 - 0.5))
                cx += sz.width + 8 * scale
            }
        }
        pillLayer.frame = NSRect(x: 0, y: 0, width: pillSize.width, height: pillSize.height)
        pillLayer.contentsScale = backing
        pillLayer.contents = img
    }

    // MARK: Mouse Handling

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func scrollWheel(with event: NSEvent) {
        if event.modifierFlags.contains(.command) {
            let delta = Double(event.scrollingDeltaY) * (event.hasPreciseScrollingDeltas ? 0.004 : 0.04)
            if abs(delta) > 0.001, let ctrl = controller {
                ctrl.setScale(ctrl.config.scale + delta)
            }
            return
        }
        super.scrollWheel(with: event)
    }

    override func mouseDown(with event: NSEvent) {
        dragStartScreen = NSEvent.mouseLocation
        dragStartOrigin = window?.frame.origin ?? .zero
        didDrag = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let win = window else { return }
        let cur = NSEvent.mouseLocation
        let dx = cur.x - dragStartScreen.x
        let dy = cur.y - dragStartScreen.y
        if hypot(dx, dy) > 3.5 { didDrag = true }
        if didDrag {
            let proposed = NSPoint(x: dragStartOrigin.x + dx, y: dragStartOrigin.y + dy)
            let origin = controller?.clampedPetOrigin(proposed, size: win.frame.size, preferCursorScreen: true) ?? proposed
            win.setFrameOrigin(origin)
            controller?.repositionCardPanel()
        }
    }

    override func mouseUp(with event: NSEvent) {
        if didDrag {
            if let win = window, let controller = controller {
                let frame = win.frame
                let origin = controller.clampedPetOrigin(frame.origin, size: frame.size, preferCursorScreen: true)
                if origin != frame.origin {
                    win.setFrameOrigin(origin)
                    controller.repositionCardPanel()
                }
                controller.savePetPosition(win.frame.origin)
            }
        } else {
            controller?.toggleCardPanel(userInitiated: true)
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        guard let menu = controller?.buildContextMenu() else { return }
        NSMenu.popUpContextMenu(menu, with: event, for: self)
    }
}

// MARK: - Task Row View (inside Mini Parallel-Task Card)

final class TaskRowView: NSView {
    private let task: TaskRecord
    private let advisor: AdvisorSnapshot?
    private let onClick: (String) -> Void
    private let onDismiss: (String) -> Void
    private var hovered = false
    private var dismissHovered = false
    private var trackingArea: NSTrackingArea?

    init(task: TaskRecord, advisor: AdvisorSnapshot?, width: CGFloat, height: CGFloat, onClick: @escaping (String) -> Void, onDismiss: @escaping (String) -> Void) {
        self.task = task
        self.advisor = advisor
        self.onClick = onClick
        self.onDismiss = onDismiss
        super.init(frame: NSRect(x: 0, y: 0, width: width, height: height))
        wantsLayer = true
        layer?.cornerRadius = 9
    }

    required init?(coder: NSCoder) { fatalError() }

    private var dismissVisualRect: NSRect {
        NSRect(x: bounds.width - 25, y: bounds.height - 23, width: 17, height: 17)
    }

    private var dismissHitRect: NSRect {
        dismissVisualRect.insetBy(dx: -4, dy: -4)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let ta = trackingArea { removeTrackingArea(ta) }
        trackingArea = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(trackingArea!)
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        let pt = convert(event.locationInWindow, from: nil)
        dismissHovered = dismissHitRect.contains(pt)
        needsDisplay = true
    }

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let nowDismiss = dismissHitRect.contains(pt)
        if nowDismiss != dismissHovered {
            dismissHovered = nowDismiss
            needsDisplay = true
        }
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        dismissHovered = false
        needsDisplay = true
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        // Claim mouseDown inside non-activating floating panel so mouseUp reliably fires.
    }

    override func mouseUp(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if dismissHitRect.contains(pt) {
            onDismiss(task.conversationId)
            return
        }
        if bounds.contains(pt) {
            onClick(task.conversationId)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let bg: NSColor
        if hovered {
            bg = NSColor(calibratedWhite: 1.0, alpha: 0.14)
        } else if task.state.isAlert {
            bg = task.state.accentColor.withAlphaComponent(0.11)
        } else {
            bg = NSColor(calibratedWhite: 1.0, alpha: 0.04)
        }
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 2), xRadius: 9, yRadius: 9)
        bg.setFill()
        path.fill()

        if task.state.isAlert {
            task.state.accentColor.withAlphaComponent(0.42).setStroke()
            path.lineWidth = 0.9
            path.stroke()
        }

        // Status indicator dot
        let dotR: CGFloat = 8.0
        let dotRect = NSRect(x: 11, y: bounds.midY - dotR / 2, width: dotR, height: dotR)
        task.state.accentColor.setFill()
        NSBezierPath(ovalIn: dotRect).fill()

        let textLeft: CGFloat = 27
        let rightPad: CGFloat = 10

        // Single-row dismiss 'x' button at top-right
        let xRect = dismissVisualRect
        if dismissHovered {
            NSColor(calibratedWhite: 1.0, alpha: 0.24).setFill()
            NSBezierPath(ovalIn: xRect).fill()
        } else if hovered {
            NSColor(calibratedWhite: 1.0, alpha: 0.09).setFill()
            NSBezierPath(ovalIn: xRect).fill()
        }
        let xColor: NSColor = dismissHovered
            ? NSColor(calibratedWhite: 1.0, alpha: 0.98)
            : (hovered ? NSColor(calibratedWhite: 0.88, alpha: 0.88) : NSColor(calibratedWhite: 0.72, alpha: 0.42))
        xColor.setStroke()
        let cx = xRect.midX
        let cy = xRect.midY
        let arm: CGFloat = 3.4
        let xPath = NSBezierPath()
        xPath.lineWidth = 1.35
        xPath.lineCapStyle = .round
        xPath.move(to: NSPoint(x: cx - arm, y: cy - arm))
        xPath.line(to: NSPoint(x: cx + arm, y: cy + arm))
        xPath.move(to: NSPoint(x: cx - arm, y: cy + arm))
        xPath.line(to: NSPoint(x: cx + arm, y: cy - arm))
        xPath.stroke()

        // Relative time placed cleanly to the left of the dismiss 'x'
        let ageText = formatRelativeAge(task.updatedAt)
        let ageAttr = NSAttributedString(string: ageText, attributes: [
            .font: NSFont.systemFont(ofSize: 10, weight: .regular),
            .foregroundColor: NSColor(calibratedWhite: 0.68, alpha: 1.0)
        ])
        let ageSize = ageAttr.size()
        let ageX = xRect.minX - 6 - ageSize.width
        ageAttr.draw(at: NSPoint(x: ageX, y: bounds.height - 20))

        // Optional compact context token pill (e.g. 186K) to the left of relative age
        var rightAnchorX = ageX
        if let adv = advisor, adv.ctxTokens > 0 {
            let ctxText = formatCtxTokens(adv.ctxTokens)
            let ctxColor = ctxBadgeColor(adv.ctxTokens)
            let ctxAttr = NSAttributedString(string: ctxText, attributes: [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .bold),
                .foregroundColor: ctxColor
            ])
            let csz = ctxAttr.size()
            let cw = csz.width + 8
            let cRect = NSRect(x: ageX - 6 - cw, y: bounds.height - 21, width: cw, height: 14)
            ctxColor.withAlphaComponent(0.16).setFill()
            NSBezierPath(roundedRect: cRect, xRadius: 4, yRadius: 4).fill()
            ctxAttr.draw(at: NSPoint(x: cRect.minX + 4, y: cRect.minY + 1))
            rightAnchorX = cRect.minX
        }

        // Top line: [Parent] Title (for BTW) or [Project] Title (for Main)
        var topPrefix = ""
        var prefixColor = NSColor(calibratedRed: 0.72, green: 0.84, blue: 1.0, alpha: 0.95)
        if task.isBtwThread {
            let rawParent = (task.parentTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !rawParent.isEmpty {
                let shortParent = rawParent.count > 16 ? String(rawParent.prefix(16)) + "…" : rawParent
                topPrefix = "[\(shortParent)] "
                prefixColor = NSColor(calibratedRed: 0.82, green: 0.74, blue: 1.0, alpha: 0.95)
            } else if !task.project.isEmpty {
                topPrefix = "[\(task.project)] "
                prefixColor = NSColor(calibratedRed: 0.82, green: 0.74, blue: 1.0, alpha: 0.95)
            }
        } else if !task.project.isEmpty {
            topPrefix = "[\(task.project)] "
        }
        let titleMaxW = rightAnchorX - textLeft - 8
        let pStyle = NSMutableParagraphStyle()
        pStyle.lineBreakMode = .byTruncatingTail

        let titleStr = NSMutableAttributedString()
        if !topPrefix.isEmpty {
            titleStr.append(NSAttributedString(string: topPrefix, attributes: [
                .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
                .foregroundColor: prefixColor,
                .paragraphStyle: pStyle
            ]))
        }
        titleStr.append(NSAttributedString(string: task.displayTitle, attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
            .foregroundColor: NSColor.white,
            .paragraphStyle: pStyle
        ]))
        titleStr.draw(in: NSRect(x: textLeft, y: bounds.height - 23, width: max(40, titleMaxW), height: 18))

        let tipText = (advisor?.summaryTip ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let hasTip = !tipText.isEmpty
        let stateY: CGFloat = hasTip ? 26 : 7

        // State badge + Detail
        let badgeText = task.state.shortLabel
        let badgeAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 9.5, weight: .bold),
            .foregroundColor: task.state.accentColor
        ]
        let badgeAttrStr = NSAttributedString(string: badgeText, attributes: badgeAttrs)
        let bsz = badgeAttrStr.size()
        let bRect = NSRect(x: textLeft, y: stateY, width: bsz.width + 10, height: 15)
        task.state.accentColor.withAlphaComponent(0.18).setFill()
        NSBezierPath(roundedRect: bRect, xRadius: 4, yRadius: 4).fill()
        badgeAttrStr.draw(at: NSPoint(x: bRect.minX + 5, y: bRect.minY + 1.5))

        let detailLeft = bRect.maxX + 6
        let detailW = bounds.width - detailLeft - rightPad
        let detailAttr = NSAttributedString(string: task.detail.isEmpty ? task.state.shortLabel : task.detail, attributes: [
            .font: NSFont.systemFont(ofSize: 11, weight: .regular),
            .foregroundColor: NSColor(calibratedWhite: 0.80, alpha: 1.0),
            .paragraphStyle: pStyle
        ])
        detailAttr.draw(in: NSRect(x: detailLeft, y: stateY - 0.5, width: max(30, detailW), height: 16))

        if hasTip, let adv = advisor {
            let sevColor = advisorSeverityColor(adv.severity)
            let advBadge = NSAttributedString(string: "建议", attributes: [
                .font: NSFont.systemFont(ofSize: 9, weight: .bold),
                .foregroundColor: sevColor
            ])
            let abSz = advBadge.size()
            let abRect = NSRect(x: textLeft, y: 6, width: abSz.width + 8, height: 14)
            sevColor.withAlphaComponent(0.16).setFill()
            NSBezierPath(roundedRect: abRect, xRadius: 3.5, yRadius: 3.5).fill()
            advBadge.draw(at: NSPoint(x: abRect.minX + 4, y: abRect.minY + 1))

            let tipLeft = abRect.maxX + 6
            let tipW = bounds.width - tipLeft - rightPad
            let tipAttr = NSAttributedString(string: tipText, attributes: [
                .font: NSFont.systemFont(ofSize: 10.5, weight: .medium),
                .foregroundColor: sevColor.blended(withFraction: 0.35, of: .white) ?? NSColor(calibratedWhite: 0.90, alpha: 1.0),
                .paragraphStyle: pStyle
            ])
            tipAttr.draw(in: NSRect(x: tipLeft, y: 5.5, width: max(30, tipW), height: 15))
        }
    }

    private func formatRelativeAge(_ date: Date) -> String {
        let sec = Int(max(0, Date().timeIntervalSince(date)))
        if sec < 45 { return "刚刚" }
        if sec < 3600 { return "\(sec / 60)m" }
        return "\(sec / 3600)h"
    }
}

// MARK: - Mini Parallel-Task Card Controller

final class CardBorderOverlayView: NSView {
    let cornerRadius: CGFloat
    init(frame: NSRect, cornerRadius: CGFloat) {
        self.cornerRadius = cornerRadius
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func draw(_ dirtyRect: NSRect) {
        let inset = bounds.insetBy(dx: 0.5, dy: 0.5)
        let path = NSBezierPath(roundedRect: inset, xRadius: cornerRadius - 0.5, yRadius: cornerRadius - 0.5)
        NSColor(calibratedWhite: 1.0, alpha: 0.16).setStroke()
        path.lineWidth = 1.0
        path.stroke()
    }
}

enum CardTabMode: String {
    case main
    case btw
}

final class CardTabBarView: NSView {
    var selected: CardTabMode = .main
    var mainAlerts: Int = 0
    var mainActive: Int = 0
    var btwAlerts: Int = 0
    var btwActive: Int = 0
    var mainDotColor: NSColor? = nil
    var btwDotColor: NSColor? = nil
    var onSelect: ((CardTabMode) -> Void)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {}

    override func mouseUp(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        guard bounds.contains(pt) else { return }
        let next: CardTabMode = pt.x < bounds.midX ? .main : .btw
        if next != selected {
            selected = next
            needsDisplay = true
            onSelect?(next)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let trough = NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8)
        NSColor(calibratedWhite: 1.0, alpha: 0.07).setFill()
        trough.fill()

        let pad: CGFloat = 2
        let segW = (bounds.width - pad * 3) / 2
        let segH = bounds.height - pad * 2
        let leftRect = NSRect(x: pad, y: pad, width: segW, height: segH)
        let rightRect = NSRect(x: pad * 2 + segW, y: pad, width: segW, height: segH)

        let activeRect = (selected == .main) ? leftRect : rightRect
        let pill = NSBezierPath(roundedRect: activeRect, xRadius: 6, yRadius: 6)
        NSColor(calibratedWhite: 1.0, alpha: 0.17).setFill()
        pill.fill()

        drawLabel("主对话 \(mainAlerts)待·\(mainActive)运", in: leftRect, isSelected: selected == .main, dotColor: mainDotColor)
        drawLabel("BTW \(btwAlerts)待·\(btwActive)运", in: rightRect, isSelected: selected == .btw, dotColor: btwDotColor)
    }

    private func drawLabel(_ text: String, in rect: NSRect, isSelected: Bool, dotColor: NSColor?) {
        let attr = NSAttributedString(string: text, attributes: [
            .font: NSFont.systemFont(ofSize: 11, weight: isSelected ? .semibold : .medium),
            .foregroundColor: isSelected ? NSColor.white : NSColor(calibratedWhite: 0.76, alpha: 1.0)
        ])
        let sz = attr.size()
        let dotSpace: CGFloat = dotColor != nil ? 10 : 0
        let totalW = sz.width + dotSpace
        let startX = rect.midX - totalW / 2
        let textY = rect.midY - sz.height / 2
        if let dc = dotColor {
            dc.setFill()
            NSBezierPath(ovalIn: NSRect(x: startX, y: rect.midY - 3, width: 6, height: 6)).fill()
            attr.draw(at: NSPoint(x: startX + 10, y: textY))
        } else {
            attr.draw(at: NSPoint(x: startX, y: textY))
        }
    }
}

final class AdvisorFooterView: NSView {
    var advisor: AdvisorSnapshot?
    var titleText: String = ""
    var onClick: ((String) -> Void)?
    var onDismiss: ((String) -> Void)?
    private var hovered = false
    private var dismissHovered = false
    private var trackingArea: NSTrackingArea?

    private var dismissVisualRect: NSRect {
        NSRect(x: bounds.width - 25, y: bounds.height - 23, width: 16, height: 16)
    }

    private var dismissHitRect: NSRect {
        dismissVisualRect.insetBy(dx: -4, dy: -4)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let ta = trackingArea { removeTrackingArea(ta) }
        trackingArea = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(trackingArea!)
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        let pt = convert(event.locationInWindow, from: nil)
        dismissHovered = dismissHitRect.contains(pt)
        needsDisplay = true
    }

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let nowDismiss = dismissHitRect.contains(pt)
        if nowDismiss != dismissHovered {
            dismissHovered = nowDismiss
            needsDisplay = true
        }
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        dismissHovered = false
        needsDisplay = true
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {}

    override func mouseUp(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        guard let cid = advisor?.conversationId else { return }
        if dismissHitRect.contains(pt) {
            onDismiss?(cid)
            return
        }
        if bounds.contains(pt) {
            onClick?(cid)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let adv = advisor else { return }
        NSColor(calibratedWhite: 1.0, alpha: 0.12).setFill()
        NSRect(x: 8, y: bounds.height - 1, width: bounds.width - 16, height: 0.8).fill()

        let boxRect = bounds.insetBy(dx: 6, dy: 4)
        let path = NSBezierPath(roundedRect: boxRect, xRadius: 8, yRadius: 8)
        let bg: NSColor = hovered
            ? NSColor(calibratedWhite: 1.0, alpha: 0.12)
            : NSColor(calibratedWhite: 1.0, alpha: 0.045)
        bg.setFill()
        path.fill()

        let sevColor = advisorSeverityColor(adv.severity)
        if adv.severity == "warn" || adv.severity == "crit" {
            sevColor.withAlphaComponent(0.35).setStroke()
            path.lineWidth = 0.8
            path.stroke()
        }

        let leftX: CGFloat = 14
        let rightPad: CGFloat = 14
        let pStyle = NSMutableParagraphStyle()
        pStyle.lineBreakMode = .byTruncatingTail

        // Dismiss 'x' button at top-right of footer box
        let xRect = dismissVisualRect
        if dismissHovered {
            NSColor(calibratedWhite: 1.0, alpha: 0.24).setFill()
            NSBezierPath(ovalIn: xRect).fill()
        } else if hovered {
            NSColor(calibratedWhite: 1.0, alpha: 0.09).setFill()
            NSBezierPath(ovalIn: xRect).fill()
        }
        let xColor: NSColor = dismissHovered
            ? NSColor(calibratedWhite: 1.0, alpha: 0.98)
            : (hovered ? NSColor(calibratedWhite: 0.88, alpha: 0.88) : NSColor(calibratedWhite: 0.72, alpha: 0.42))
        xColor.setStroke()
        let cx = xRect.midX
        let cy = xRect.midY
        let arm: CGFloat = 3.2
        let xPath = NSBezierPath()
        xPath.lineWidth = 1.3
        xPath.lineCapStyle = .round
        xPath.move(to: NSPoint(x: cx - arm, y: cy - arm))
        xPath.line(to: NSPoint(x: cx + arm, y: cy + arm))
        xPath.move(to: NSPoint(x: cx - arm, y: cy + arm))
        xPath.line(to: NSPoint(x: cx + arm, y: cy - arm))
        xPath.stroke()

        // Top line: [额度] Title + ctxTokens pill + cache%
        let tagAttr = NSAttributedString(string: "额度", attributes: [
            .font: NSFont.systemFont(ofSize: 9.5, weight: .bold),
            .foregroundColor: sevColor
        ])
        let tsz = tagAttr.size()
        let tRect = NSRect(x: leftX, y: bounds.height - 23, width: tsz.width + 8, height: 15)
        sevColor.withAlphaComponent(0.18).setFill()
        NSBezierPath(roundedRect: tRect, xRadius: 4, yRadius: 4).fill()
        tagAttr.draw(at: NSPoint(x: tRect.minX + 4, y: tRect.minY + 1.5))

        let cachePct = Int(round(adv.cacheRate * 100))
        let cacheText = adv.cacheRate > 0 ? "缓存 \(cachePct)%" : ""
        let cacheAttr = NSAttributedString(string: cacheText, attributes: [
            .font: NSFont.systemFont(ofSize: 10, weight: .regular),
            .foregroundColor: NSColor(calibratedWhite: 0.68, alpha: 1.0)
        ])
        let cacheSz = cacheAttr.size()
        let cacheAnchorRight = xRect.minX - 6
        let cacheX = cacheAnchorRight - cacheSz.width
        if !cacheText.isEmpty {
            cacheAttr.draw(at: NSPoint(x: cacheX, y: bounds.height - 21))
        }

        let ctxText = formatCtxTokens(adv.ctxTokens)
        let ctxColor = ctxBadgeColor(adv.ctxTokens)
        let ctxAttr = NSAttributedString(string: ctxText, attributes: [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .bold),
            .foregroundColor: ctxColor
        ])
        let csz = ctxAttr.size()
        let cw = csz.width + 8
        let cX = (cacheText.isEmpty ? cacheAnchorRight : cacheX - 6) - cw
        let cRect = NSRect(x: cX, y: bounds.height - 22.5, width: cw, height: 14)
        ctxColor.withAlphaComponent(0.16).setFill()
        NSBezierPath(roundedRect: cRect, xRadius: 4, yRadius: 4).fill()
        ctxAttr.draw(at: NSPoint(x: cRect.minX + 4, y: cRect.minY + 1))

        let titleX = tRect.maxX + 6
        let titleW = max(40, cRect.minX - titleX - 6)
        let display = titleText.isEmpty ? "对话 \(String(adv.conversationId.prefix(8)))" : titleText
        let titleAttr = NSAttributedString(string: display, attributes: [
            .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
            .foregroundColor: NSColor.white,
            .paragraphStyle: pStyle
        ])
        titleAttr.draw(in: NSRect(x: titleX, y: bounds.height - 23.5, width: titleW, height: 16))

        // Bottom line: summaryTip or model tier recommendation
        let subText: String
        let tip = adv.summaryTip.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tip.isEmpty {
            subText = tip
        } else if !adv.recLabel.isEmpty {
            let cur = adv.currentModel.isEmpty ? "当前模型" : adv.currentModel
            subText = "\(cur) · 推荐\(adv.recLabel)"
        } else {
            subText = "点击直达对话 · 可随时执行 /compact 或生成交接卡"
        }
        let subColor = !tip.isEmpty
            ? (sevColor.blended(withFraction: 0.35, of: .white) ?? NSColor(calibratedWhite: 0.86, alpha: 1.0))
            : NSColor(calibratedWhite: 0.76, alpha: 1.0)
        let subAttr = NSAttributedString(string: subText, attributes: [
            .font: NSFont.systemFont(ofSize: 10.5, weight: !tip.isEmpty ? .medium : .regular),
            .foregroundColor: subColor,
            .paragraphStyle: pStyle
        ])
        subAttr.draw(in: NSRect(x: leftX, y: 8, width: bounds.width - leftX - rightPad, height: 15))
    }
}

final class TaskCardViewController {
    let panel: FloatingPanel
    private let effectView: NSVisualEffectView
    private let borderOverlay: CardBorderOverlayView
    private let headerTitle = NSTextField(labelWithString: "并行任务")
    private let headerSubtitle = NSTextField(labelWithString: "")
    private let clearBtn = NSButton(title: "清已完成", target: nil, action: nil)
    private let closeBtn = NSButton(title: "收起", target: nil, action: nil)
    private let tabBar = CardTabBarView(frame: .zero)
    private let scrollView = NSScrollView()
    private let stackView = NSStackView()
    private let emptyLabel = NSTextField(labelWithString: "当前没有活跃任务\n新对话启动后会自动显示在这里")
    private let advisorFooter = AdvisorFooterView(frame: .zero)

    private let cardWidth: CGFloat = 352
    private let maxListHeight: CGFloat = 316
    private let cardCornerRadius: CGFloat = 14
    weak var controller: DeskPetController?

    private static func makeRoundedMaskImage(cornerRadius: CGFloat) -> NSImage {
        let side = cornerRadius * 2 + 2
        let img = NSImage(size: NSSize(width: side, height: side), flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: cornerRadius, yRadius: cornerRadius).fill()
            return true
        }
        img.capInsets = NSEdgeInsets(top: cornerRadius, left: cornerRadius, bottom: cornerRadius, right: cornerRadius)
        img.resizingMode = .stretch
        return img
    }

    init() {
        let initRect = NSRect(x: 0, y: 0, width: cardWidth, height: 140)
        panel = FloatingPanel(
            contentRect: initRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isFloatingPanel = true
        panel.worksWhenModal = true
        panel.level = PetWindowLevelMode.topmost.cardLevel
        panel.collectionBehavior = PetWindowLevelMode.topmost.collectionBehavior
        panel.ignoresMouseEvents = false
        panel.isMovableByWindowBackground = false
        panel.hidesOnDeactivate = false

        effectView = NSVisualEffectView(frame: initRect)
        effectView.material = .hudWindow
        effectView.blendingMode = .behindWindow
        effectView.state = .inactive
        effectView.maskImage = Self.makeRoundedMaskImage(cornerRadius: cardCornerRadius)
        effectView.appearance = NSAppearance(named: .darkAqua)
        panel.contentView = effectView

        borderOverlay = CardBorderOverlayView(frame: initRect, cornerRadius: cardCornerRadius)
        setupUI()
    }

    func setVisualEffectActive(_ active: Bool) {
        let desired: NSVisualEffectView.State = active ? .active : .inactive
        if effectView.state != desired {
            effectView.state = desired
        }
    }

    private func setupUI() {
        headerTitle.font = NSFont.systemFont(ofSize: 13, weight: .bold)
        headerTitle.textColor = .white

        headerSubtitle.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        headerSubtitle.textColor = NSColor(calibratedWhite: 0.72, alpha: 1.0)

        for btn in [clearBtn, closeBtn] {
            btn.bezelStyle = .inline
            btn.isBordered = false
            btn.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
            btn.wantsLayer = true
            btn.layer?.cornerRadius = 6
            btn.layer?.backgroundColor = NSColor(calibratedWhite: 1.0, alpha: 0.10).cgColor
            btn.contentTintColor = NSColor(calibratedWhite: 0.92, alpha: 1.0)
        }
        clearBtn.target = self
        clearBtn.action = #selector(onClearReady)
        closeBtn.target = self
        closeBtn.action = #selector(onClose)

        tabBar.onSelect = { [weak self] mode in
            self?.controller?.selectCardTab(mode)
        }
        advisorFooter.onClick = { [weak self] cid in
            self?.controller?.dismissAdvisor(cid)
            self?.controller?.openConversation(cid)
        }
        advisorFooter.onDismiss = { [weak self] cid in
            self?.controller?.dismissAdvisor(cid)
        }
        advisorFooter.isHidden = true

        scrollView.drawsBackground = false
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder

        stackView.orientation = .vertical
        stackView.alignment = .leading
        stackView.spacing = 4
        stackView.edgeInsets = NSEdgeInsets(top: 2, left: 6, bottom: 6, right: 6)

        let clipDoc = FlippedView(frame: NSRect(x: 0, y: 0, width: cardWidth, height: 60))
        clipDoc.addSubview(stackView)
        scrollView.documentView = clipDoc

        emptyLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        emptyLabel.textColor = NSColor(calibratedWhite: 0.65, alpha: 1.0)
        emptyLabel.alignment = .center
        emptyLabel.maximumNumberOfLines = 2

        effectView.addSubview(headerTitle)
        effectView.addSubview(headerSubtitle)
        effectView.addSubview(clearBtn)
        effectView.addSubview(closeBtn)
        effectView.addSubview(tabBar)
        effectView.addSubview(scrollView)
        effectView.addSubview(emptyLabel)
        effectView.addSubview(advisorFooter)
        effectView.addSubview(borderOverlay)
    }

    @objc private func onClearReady() {
        controller?.clearReadyTasks()
    }

    @objc private func onClose() {
        controller?.hideCardPanel()
    }

    func update(
        allTasks: [TaskRecord],
        advisors: [String: AdvisorSnapshot],
        footerAdvisor: (snapshot: AdvisorSnapshot, title: String)?,
        tab: CardTabMode,
        alertCount: Int,
        activeCount: Int,
        readyCount: Int
    ) {
        headerSubtitle.stringValue = "总计 \(alertCount) 待处理 · \(activeCount) 运行中"
        clearBtn.isHidden = (readyCount == 0)

        let mainTasks = allTasks.filter { !$0.isBtwThread }
        let btwTasks = allTasks.filter { $0.isBtwThread }
        let visibleTasks = (tab == .main) ? mainTasks : btwTasks

        func dotFor(_ list: [TaskRecord]) -> NSColor? {
            if list.contains(where: { $0.state == .error }) { return TaskState.error.accentColor }
            if list.contains(where: { $0.state == .needs_input }) { return TaskState.needs_input.accentColor }
            if list.contains(where: { $0.state == .ready }) { return TaskState.ready.accentColor }
            return nil
        }

        tabBar.selected = tab
        tabBar.mainAlerts = mainTasks.filter { $0.state.isAlert }.count
        tabBar.mainActive = mainTasks.filter { $0.state.isActiveWork }.count
        tabBar.btwAlerts = btwTasks.filter { $0.state.isAlert }.count
        tabBar.btwActive = btwTasks.filter { $0.state.isActiveWork }.count
        tabBar.mainDotColor = dotFor(mainTasks)
        tabBar.btwDotColor = dotFor(btwTasks)
        tabBar.needsDisplay = true

        for view in stackView.arrangedSubviews {
            stackView.removeArrangedSubview(view)
            view.removeFromSuperview()
        }

        let headerH: CGFloat = 70
        let listH: CGFloat

        if visibleTasks.isEmpty {
            emptyLabel.stringValue = (tab == .main)
                ? "当前没有活跃主对话\n新对话启动后会自动显示在这里"
                : "当前没有活跃 BTW 对话\n开启 /btw 支线讨论后会自动同步到这里"
            emptyLabel.isHidden = false
            scrollView.isHidden = true
            listH = 56
        } else {
            emptyLabel.isHidden = true
            scrollView.isHidden = false
            let rowW = cardWidth - 14
            var totalContentH: CGFloat = 8
            for t in visibleTasks {
                let adv = advisors[t.conversationId]
                let hasTip = !(adv?.summaryTip ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                let rowH: CGFloat = hasTip ? 68 : 52
                let row = TaskRowView(task: t, advisor: adv, width: rowW, height: rowH, onClick: { [weak self] cid in
                    self?.controller?.openConversation(cid)
                }, onDismiss: { [weak self] cid in
                    self?.controller?.dismissTask(cid)
                })
                row.translatesAutoresizingMaskIntoConstraints = false
                row.widthAnchor.constraint(equalToConstant: rowW).isActive = true
                row.heightAnchor.constraint(equalToConstant: rowH).isActive = true
                stackView.addArrangedSubview(row)
                totalContentH += rowH + 4
            }
            listH = min(maxListHeight, totalContentH)
            if let doc = scrollView.documentView {
                doc.frame = NSRect(x: 0, y: 0, width: cardWidth, height: max(totalContentH, listH))
                stackView.frame = NSRect(x: 0, y: 0, width: cardWidth, height: totalContentH)
            }
        }

        let footerH: CGFloat
        if let f = footerAdvisor {
            footerH = 52
            advisorFooter.advisor = f.snapshot
            advisorFooter.titleText = f.title
            advisorFooter.isHidden = false
            advisorFooter.needsDisplay = true
        } else {
            footerH = 0
            advisorFooter.advisor = nil
            advisorFooter.isHidden = true
        }

        let totalH = headerH + listH + footerH + 4
        var f = panel.frame
        f.size = NSSize(width: cardWidth, height: totalH)
        panel.setFrame(f, display: true)
        effectView.frame = NSRect(origin: .zero, size: f.size)
        borderOverlay.frame = NSRect(origin: .zero, size: f.size)
        borderOverlay.needsDisplay = true
        panel.invalidateShadow()

        headerTitle.frame = NSRect(x: 12, y: totalH - 28, width: 60, height: 18)
        headerSubtitle.frame = NSRect(x: 72, y: totalH - 27, width: 168, height: 16)
        closeBtn.frame = NSRect(x: cardWidth - 46, y: totalH - 30, width: 36, height: 22)
        clearBtn.frame = NSRect(x: cardWidth - 110, y: totalH - 30, width: 58, height: 22)
        tabBar.frame = NSRect(x: 10, y: totalH - 62, width: cardWidth - 20, height: 26)
        scrollView.frame = NSRect(x: 0, y: 4 + footerH, width: cardWidth, height: listH)
        emptyLabel.frame = NSRect(x: 16, y: 12 + footerH, width: cardWidth - 32, height: 38)
        advisorFooter.frame = NSRect(x: 0, y: 2, width: cardWidth, height: footerH)
    }
}

final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

// MARK: - Main Controller

final class DeskPetController: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    var config = loadConfig()
    let skinLibrary = SkinLibrary()
    var currentSkin: SkinDescriptor { skinLibrary.resolve(config.skin) }

    private var token = loadOrCreateToken()
    private var server: LoopbackHTTPServer?
    private var petPanel: FloatingPanel!
    private var petView: PetCanvasView!
    private var cardVC: TaskCardViewController!

    private var tasks: [String: TaskRecord] = loadSavedTasks()
    private var advisorSnapshots: [String: AdvisorSnapshot] = loadSavedAdvisors()
    private var recentMeta: [String: (title: String, project: String, isBtw: Bool, parentId: String, parentTitle: String)] = [:]
    private var latestTruthSnap: LocalTruthSnapshot? = nil
    private var dismissedAt: [String: TimeInterval] = loadDismissedMap()
    private var selectedTab: CardTabMode = .main
    private var cardOpen = false
    private var cardManuallyOpened = false
    private var cardNeedsRefresh = true
    private var hiddenByFullscreen = false
    private var lastActivityTime = Date()
    private(set) var animTime: Double = 0.0
    private weak var scaleValueLabel: NSTextField?

    private var animTimer: Timer?
    private var animTimerInterval: TimeInterval = 0
    private var hygieneTimer: Timer?
    private var hygieneFastMode: Bool? = nil
    private var reconcileTimer: Timer?
    private var reconcileFastMode: Bool? = nil
    private var globalOutsideClickMonitor: Any?
    private var localOutsideClickMonitor: Any?
    private var workspaceObservers: [NSObjectProtocol] = []
    private var appObservers: [NSObjectProtocol] = []
    private let reconcileQueue = DispatchQueue(label: "local.antigravity.deskpet.reconcile", qos: .utility)
    private var reconcileInFlight = false
    private var switchGeneration: Int = 0
    private var hotKeyRef: EventHotKeyRef?
    private var notificationAuthorized = false
    private var notificationsAvailable = false
    private var hasPromptedAccessibility = false
    private var axWarmedPid: pid_t = 0
    private var activeViewDwellCid: String = ""
    private var activeViewDwellTicks: Int = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupNotifications()
        setupPanels()
        setupWindowLevelObservers()
        setupGlobalHotkey()
        startHTTPServer()
        startTimers()
        applyVisibility()
        triggerLocalReconcileAsync()
    }

    func applicationWillTerminate(_ notification: Notification) {
        removeOutsideClickMonitors()
        for obs in workspaceObservers {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
        workspaceObservers.removeAll()
        for obs in appObservers {
            NotificationCenter.default.removeObserver(obs)
        }
        appObservers.removeAll()
        server?.stop()
        if let hk = hotKeyRef { UnregisterEventHotKey(hk) }
    }

    // MARK: Notifications (Silent macOS Banner)

    private func setupNotifications() {
        guard Bundle.main.bundleURL.pathExtension == "app" else { return }
        notificationsAvailable = true
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        if config.notificationsEnabled {
            requestNotificationAuthIfNeeded()
        }
    }

    private func requestNotificationAuthIfNeeded() {
        guard notificationsAvailable else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert]) { [weak self] granted, _ in
            DispatchQueue.main.async {
                self?.notificationAuthorized = granted
            }
        }
    }

    private func postSilentBanner(for task: TaskRecord) {
        guard config.notificationsEnabled, notificationsAvailable else { return }
        let content = UNMutableNotificationContent()
        let prefix = task.project.isEmpty ? "" : "[\(task.project)] "
        content.title = "\(prefix)\(task.state.shortLabel)"
        content.subtitle = task.displayTitle
        content.body = task.detail
        content.sound = nil // Strictly silent as requested
        content.userInfo = ["conversationId": task.conversationId]

        let req = UNNotificationRequest(
            identifier: "deskpet-\(task.conversationId)-\(Int(Date().timeIntervalSince1970))",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        if let cid = response.notification.request.content.userInfo["conversationId"] as? String {
            DispatchQueue.main.async { [weak self] in
                self?.openConversation(cid)
            }
        }
        completionHandler()
    }

    // MARK: Window Setup

    private func petWindowSize() -> NSSize {
        let s = CGFloat(config.scale)
        return NSSize(width: ceil(148 * s), height: ceil(130 * s))
    }

    private func preferredInitialScreen() -> NSScreen? {
        let mouseLoc = NSEvent.mouseLocation
        if let s = NSScreen.screens.first(where: { $0.frame.contains(mouseLoc) }) {
            return s
        }
        return NSScreen.main ?? NSScreen.screens.first
    }

    func defaultPetOrigin(for size: NSSize, on screen: NSScreen? = nil) -> NSPoint {
        guard let visibleFrame = (screen ?? preferredInitialScreen())?.visibleFrame else { return .zero }
        let proposed = NSPoint(
            x: visibleFrame.maxX - size.width - 36,
            y: visibleFrame.minY + min(260, visibleFrame.height * 0.16)
        )
        return clampedOrigin(proposed, size: size, inside: visibleFrame)
    }

    func targetScreen(for proposedRect: NSRect, preferCursorScreen: Bool) -> NSScreen? {
        let screens = NSScreen.screens
        if preferCursorScreen {
            let cursor = NSEvent.mouseLocation
            if let screen = screens.first(where: { $0.frame.contains(cursor) }) { return screen }
        }

        let midpoint = NSPoint(x: proposedRect.midX, y: proposedRect.midY)
        if let screen = screens.first(where: { $0.visibleFrame.contains(midpoint) })
            ?? screens.first(where: { $0.frame.contains(midpoint) }) {
            return screen
        }

        var largestOverlap: CGFloat = 0
        var overlappingScreen: NSScreen?
        for screen in screens {
            let overlap = screen.frame.intersection(proposedRect)
            guard !overlap.isEmpty else { continue }
            let area = overlap.width * overlap.height
            if area > largestOverlap {
                largestOverlap = area
                overlappingScreen = screen
            }
        }
        if let screen = overlappingScreen { return screen }

        func distance(to screen: NSScreen) -> CGFloat {
            let frame = screen.visibleFrame
            let dx = max(0, frame.minX - midpoint.x, midpoint.x - frame.maxX)
            let dy = max(0, frame.minY - midpoint.y, midpoint.y - frame.maxY)
            return hypot(dx, dy)
        }
        return screens.min(by: { distance(to: $0) < distance(to: $1) }) ?? preferredInitialScreen()
    }

    func clampedPetOrigin(_ proposedOrigin: NSPoint, size: NSSize, preferCursorScreen: Bool = false) -> NSPoint {
        let rect = NSRect(origin: proposedOrigin, size: size)
        guard let screen = targetScreen(for: rect, preferCursorScreen: preferCursorScreen) else { return proposedOrigin }
        return clampedOrigin(proposedOrigin, size: size, inside: screen.visibleFrame)
    }

    private func clampedOrigin(_ origin: NSPoint, size: NSSize, inside frame: NSRect) -> NSPoint {
        func clamp(_ value: CGFloat, lower: CGFloat, upper: CGFloat, length: CGFloat) -> CGFloat {
            let margin = min(4, max(0, (upper - lower - length) / 2))
            let minimum = lower + margin
            let maximum = max(minimum, upper - length - margin)
            return min(maximum, max(minimum, value))
        }
        return NSPoint(
            x: clamp(origin.x, lower: frame.minX, upper: frame.maxX, length: size.width),
            y: clamp(origin.y, lower: frame.minY, upper: frame.maxY, length: size.height)
        )
    }

    func ensurePetWithinVisibleBounds(persist: Bool) {
        let frame = petPanel.frame
        let origin = clampedPetOrigin(frame.origin, size: frame.size, preferCursorScreen: false)
        guard hypot(origin.x - frame.minX, origin.y - frame.minY) > 0.5 else { return }

        petPanel.setFrameOrigin(origin)
        let wasOffscreen = !NSScreen.screens.contains { !$0.frame.intersection(frame).isEmpty }
        if persist || (wasOffscreen && (config.posX != nil || config.posY != nil)) {
            savePetPosition(origin)
        }
        if cardOpen { repositionCardPanel() }
    }

    @discardableResult
    func resetPetPosition(showIfHidden: Bool = true) -> NSPoint {
        let wasConfigHidden = !config.visible
        config.posX = nil
        config.posY = nil
        if showIfHidden { config.visible = true }
        saveConfig(config)

        let prevHiddenByFS = hiddenByFullscreen
        let origin = defaultPetOrigin(for: petWindowSize(), on: preferredInitialScreen())
        petPanel.setFrameOrigin(origin)
        updateFullscreenVisibilityIfNeeded()
        if showIfHidden && wasConfigHidden && hiddenByFullscreen == prevHiddenByFS {
            applyVisibility()
        } else if cardOpen {
            repositionCardPanel()
        }
        return origin
    }

    private func setupPanels() {
        let sz = petWindowSize()
        let defaultOrigin = defaultPetOrigin(for: sz)
        let rawOrigin = NSPoint(x: config.posX ?? defaultOrigin.x, y: config.posY ?? defaultOrigin.y)
        let rawFrame = NSRect(origin: rawOrigin, size: sz)
        let origin = clampedPetOrigin(rawOrigin, size: sz)
        let screens = NSScreen.screens
        if (config.posX != nil || config.posY != nil), !screens.isEmpty,
           !screens.contains(where: { !$0.frame.intersection(rawFrame).isEmpty }) {
            savePetPosition(origin)
        }

        petPanel = FloatingPanel(
            contentRect: NSRect(origin: origin, size: sz),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        petPanel.isOpaque = false
        petPanel.backgroundColor = .clear
        petPanel.hasShadow = false
        petPanel.ignoresMouseEvents = false
        petPanel.hidesOnDeactivate = false

        petView = PetCanvasView(frame: NSRect(origin: .zero, size: sz))
        petView.controller = self
        petPanel.contentView = petView

        cardVC = TaskCardViewController()
        cardVC.controller = self
        applyWindowLevelMode(reassertFront: false)
        refreshCardContents()
    }

    private func resolvedWindowLevelMode() -> PetWindowLevelMode {
        return PetWindowLevelMode(rawValue: config.windowLevelMode) ?? .topmost
    }

    func applyWindowLevelMode(reassertFront: Bool = true) {
        let mode = resolvedWindowLevelMode()
        // IMPORTANT: set isFloatingPanel BEFORE level, because AppKit's NSPanel.isFloatingPanel
        // setter overwrites level to .floating (3) or .normal (0)!
        petPanel.isFloatingPanel = mode.isAlwaysOnTop
        petPanel.worksWhenModal = mode.isAlwaysOnTop
        petPanel.level = mode.petLevel
        petPanel.collectionBehavior = mode.collectionBehavior
        petPanel.ignoresMouseEvents = false

        cardVC.panel.isFloatingPanel = true
        cardVC.panel.worksWhenModal = true
        cardVC.panel.level = mode.cardLevel
        cardVC.panel.collectionBehavior = mode.collectionBehavior
        cardVC.panel.ignoresMouseEvents = false

        if reassertFront && config.visible && !hiddenByFullscreen {
            if mode.isAlwaysOnTop {
                petPanel.orderFrontRegardless()
            } else {
                petPanel.orderFront(nil)
            }
            if cardOpen {
                cardVC.panel.orderFrontRegardless()
            }
        }
    }

    func setWindowLevelMode(_ mode: PetWindowLevelMode) {
        config.windowLevelMode = mode.rawValue
        saveConfig(config)
        if mode == .topmost && hiddenByFullscreen && !isFrontmostAppFullscreenOnPetScreen() {
            hiddenByFullscreen = false
        }
        applyWindowLevelMode(reassertFront: true)
        applyVisibility()
    }

    private func setupWindowLevelObservers() {
        let wsCenter = NSWorkspace.shared.notificationCenter
        let onActivate = wsCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] _ in
            self?.updateFullscreenVisibilityIfNeeded()
            self?.reassertFrontIfNeeded(delayedRecheck: false)
        }
        let onSpace = wsCenter.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.updateFullscreenVisibilityIfNeeded()
            self?.reassertFrontIfNeeded(delayedRecheck: true)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) { [weak self] in
                self?.updateFullscreenVisibilityIfNeeded()
            }
        }
        workspaceObservers = [onActivate, onSpace]

        let onScreen = NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            self?.ensurePetWithinVisibleBounds(persist: false)
            self?.updateFullscreenVisibilityIfNeeded()
            self?.reassertFrontIfNeeded(delayedRecheck: false)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
                self?.ensurePetWithinVisibleBounds(persist: false)
                self?.updateFullscreenVisibilityIfNeeded()
                self?.reassertFrontIfNeeded(delayedRecheck: false)
            }
        }
        appObservers = [onScreen]
    }

    private func reassertFrontIfNeeded(delayedRecheck: Bool) {
        guard config.visible && !hiddenByFullscreen else { return }
        let mode = resolvedWindowLevelMode()
        guard mode.isAlwaysOnTop else { return }
        petPanel.level = mode.petLevel
        petPanel.orderFrontRegardless()
        if cardOpen {
            cardVC.panel.level = mode.cardLevel
            cardVC.panel.orderFrontRegardless()
        }
        if delayedRecheck {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) { [weak self] in
                guard let self = self, self.config.visible, !self.hiddenByFullscreen else { return }
                let m = self.resolvedWindowLevelMode()
                guard m.isAlwaysOnTop else { return }
                self.petPanel.level = m.petLevel
                self.petPanel.orderFrontRegardless()
                if self.cardOpen {
                    self.cardVC.panel.level = m.cardLevel
                    self.cardVC.panel.orderFrontRegardless()
                }
            }
        }
    }

    private func syncPetVisuals(force: Bool = false) {
        petView.syncVisuals(force: force)
        syncAnimationTimer()
    }

    private func syncAnimationTimer() {
        let visible = config.visible && !hiddenByFullscreen && petPanel.isVisible
        let visualState = effectiveVisualState()
        let skin = currentSkin
        let desiredInterval: TimeInterval
        if !visible || !skin.isAnimated(for: visualState) {
            desiredInterval = 0
        } else if skin.isBuiltIn {
            desiredInterval = 0.5 // 2 Hz for built-in pixel blink only
        } else {
            desiredInterval = 1.0 / 12.0 // multi-frame GIF playback
        }

        if desiredInterval == animTimerInterval && ((desiredInterval == 0) == (animTimer == nil)) {
            return
        }
        animTimer?.invalidate()
        animTimer = nil
        animTimerInterval = desiredInterval

        guard desiredInterval > 0 else { return }
        let t = Timer.scheduledTimer(withTimeInterval: desiredInterval, repeats: true) { [weak self] _ in
            guard let self = self, self.petPanel.isVisible else { return }
            self.animTime += desiredInterval
            self.petView.updateAnimatedFrame(elapsed: self.animTime)
        }
        t.tolerance = desiredInterval * 0.25
        animTimer = t
    }

    private func syncAdaptiveTimers() {
        let hasReady = tasks.values.contains { $0.state == .ready }
        if hygieneFastMode != hasReady || hygieneTimer == nil {
            hygieneFastMode = hasReady
            hygieneTimer?.invalidate()
            let interval: TimeInterval = hasReady ? 2.5 : 20.0
            let t = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
                self?.runHygieneAndFullscreenCheck()
            }
            t.tolerance = hasReady ? 0.5 : 5.0
            hygieneTimer = t
        }

        let isBusy = !tasks.isEmpty || Date().timeIntervalSince(lastActivityTime) < 60.0
        if reconcileFastMode != isBusy || reconcileTimer == nil {
            reconcileFastMode = isBusy
            reconcileTimer?.invalidate()
            let interval: TimeInterval = isBusy ? 5.0 : 15.0
            let t = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
                self?.triggerLocalReconcileAsync()
            }
            t.tolerance = isBusy ? 1.0 : 3.0
            reconcileTimer = t
        }
    }

    private func startTimers() {
        syncAdaptiveTimers()
        syncPetVisuals(force: true)
    }

    private func startHTTPServer() {
        server = LoopbackHTTPServer(port: config.port, token: token) { [weak self] method, path, _, body in
            guard let self = self else { return (500, Data("{\"ok\":false}".utf8)) }
            return self.handleHTTP(method: method, path: path, body: body)
        }
        server?.start()
    }

    private func handleHTTP(method: String, path: String, body: Data) -> (Int, Data) {
        if method == "GET" && path == "/status" {
            var payload: [String: Any] = [:]
            DispatchQueue.main.sync {
                let ordered = self.orderedTasks()
                let counts = self.summaryCounts()
                let activeSkin = self.currentSkin
                let mainList = ordered.filter { !$0.isBtwThread }
                let btwList = ordered.filter { $0.isBtwThread }
                payload = [
                    "ok": true,
                    "skin": activeSkin.id,
                    "configuredSkin": self.config.skin,
                    "scale": round(self.config.scale * 100) / 100,
                    "isBuiltIn": activeSkin.isBuiltIn,
                    "loadedStates": Array(activeSkin.stateImages.keys).sorted(),
                    "visible": self.config.visible,
                    "hiddenByFullscreen": self.hiddenByFullscreen,
                    "windowLevelMode": self.resolvedWindowLevelMode().rawValue,
                    "windowLevel": self.petPanel.level.rawValue,
                    "cardOpen": self.cardOpen,
                    "petOrigin": ["x": Int(self.petPanel.frame.origin.x), "y": Int(self.petPanel.frame.origin.y)],
                    "notificationsEnabled": self.config.notificationsEnabled,
                    "autoSwitchConversation": self.config.autoSwitchConversation,
                    "autoPopOnUrgent": self.config.autoPopOnUrgent,
                    "accessibilityTrusted": AXIsProcessTrusted(),
                    "alerts": counts.alerts,
                    "readyCount": counts.ready,
                    "active": counts.active,
                    "selectedTab": self.selectedTab.rawValue,
                    "mainCount": mainList.count,
                    "mainAlerts": mainList.filter { $0.state.isAlert }.count,
                    "mainActive": mainList.filter { $0.state.isActiveWork }.count,
                    "btwCount": btwList.count,
                    "btwAlerts": btwList.filter { $0.state.isAlert }.count,
                    "btwActive": btwList.filter { $0.state.isActiveWork }.count,
                    "advisorCount": self.advisorSnapshots.count,
                    "recentAdvisor": self.recentFooterAdvisorPayload(),
                    "tasks": ordered.map { t -> [String: Any] in
                        var item: [String: Any] = [
                            "conversationId": t.conversationId,
                            "project": t.project,
                            "title": t.displayTitle,
                            "isBtw": t.isBtwThread,
                            "parentId": t.parentId ?? "",
                            "parentTitle": t.parentTitle ?? "",
                            "state": t.state.rawValue,
                            "detail": t.detail
                        ]
                        if let adv = self.advisorSnapshots[t.conversationId] {
                            item["ctxTokens"] = adv.ctxTokens
                            item["cacheRate"] = adv.cacheRate
                            item["recTier"] = adv.recTier
                            item["recLabel"] = adv.recLabel
                            item["severity"] = adv.severity
                            item["summaryTip"] = adv.summaryTip
                        }
                        return item
                    }
                ]
            }
            let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
            return (200, data)
        }

        if method == "POST" && path == "/state" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let cid = obj["conversationId"] as? String, !cid.isEmpty else {
                return (400, Data("{\"ok\":false}".utf8))
            }
            let stateStr = (obj["state"] as? String) ?? "running"
            let project = (obj["project"] as? String) ?? ""
            let title = (obj["title"] as? String) ?? ""
            let titleIsReal = (obj["titleIsReal"] as? Bool) ?? false
            let detail = (obj["detail"] as? String) ?? ""
            let isSubagent = (obj["isSubagent"] as? Bool) ?? false
            let isBtw = obj["isBtw"] as? Bool
            let parentId = obj["parentId"] as? String
            let parentTitle = obj["parentTitle"] as? String
            let silent = (obj["silent"] as? Bool) ?? false
            let updatedAt: Date
            if let ms = obj["updatedAtMs"] as? Double, ms > 1_000_000_000_000 {
                updatedAt = Date(timeIntervalSince1970: ms / 1000.0)
            } else {
                updatedAt = Date()
            }

            DispatchQueue.main.async { [weak self] in
                self?.ingestStateUpdate(
                    cid: cid, project: project, title: title, titleIsReal: titleIsReal,
                    state: TaskState(rawValue: stateStr) ?? .running, detail: detail,
                    isSubagent: isSubagent, isBtw: isBtw, parentId: parentId, parentTitle: parentTitle,
                    updatedAt: updatedAt, silent: silent
                )
            }
            return (200, Data("{\"ok\":true}".utf8))
        }

        if method == "POST" && path == "/advisor" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let cid = obj["conversationId"] as? String, !cid.isEmpty else {
                return (400, Data("{\"ok\":false}".utf8))
            }
            if (obj["isSubagent"] as? Bool) == true {
                return (200, Data("{\"ok\":true,\"ignored\":\"subagent\"}".utf8))
            }
            let snap = AdvisorSnapshot(
                conversationId: cid,
                isBtw: (obj["isBtw"] as? Bool) ?? false,
                ctxTokens: (obj["ctxTokens"] as? NSNumber)?.intValue ?? 0,
                maxCtxTokens: (obj["maxCtxTokens"] as? NSNumber)?.intValue ?? 0,
                cacheRate: (obj["cacheRate"] as? NSNumber)?.doubleValue ?? 0.0,
                currentModel: (obj["currentModel"] as? String) ?? "",
                currentTier: (obj["currentTier"] as? String) ?? "balanced",
                recTier: (obj["recTier"] as? String) ?? "balanced",
                recLabel: (obj["recLabel"] as? String) ?? "",
                tierDiff: (obj["tierDiff"] as? NSNumber)?.intValue ?? 0,
                severity: (obj["severity"] as? String) ?? "ok",
                summaryTip: (obj["summaryTip"] as? String) ?? "",
                updatedAt: Date()
            )
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                if let truth = self.latestTruthSnap {
                    let isKnownSub = (truth.dbRows[cid]?.parentId.isEmpty == false) && (truth.btwAnns[cid] == nil)
                    if isKnownSub {
                        return
                    }
                }
                if snap.ctxTokens > 0 {
                    self.advisorSnapshots[cid] = snap
                    saveAdvisors(self.advisorSnapshots)
                    self.refreshCardContents()
                }
            }
            return (200, Data("{\"ok\":true}".utf8))
        }

        if method == "POST" && path == "/reload-skins" {
            var count = 0
            DispatchQueue.main.sync {
                self.skinLibrary.reload()
                count = self.skinLibrary.skins.count
                self.syncPetVisuals(force: true)
            }
            return (200, Data("{\"ok\":true,\"count\":\(count)}".utf8))
        }

        if method == "POST" && path == "/set-skin" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let rawSkinId = obj["skin"] as? String,
                  !rawSkinId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return (400, Data("{\"ok\":false}".utf8))
            }
            let skinId = normalizeSkinId(rawSkinId)
            var resolved = ""
            DispatchQueue.main.sync {
                self.skinLibrary.reload()
                self.config.skin = skinId
                saveConfig(self.config)
                resolved = self.currentSkin.id
                self.syncPetVisuals(force: true)
            }
            let resp = (try? JSONSerialization.data(withJSONObject: ["ok": true, "skin": resolved])) ?? Data("{\"ok\":true,\"skin\":\"\(resolved)\"}".utf8)
            return (200, resp)
        }

        if method == "POST" && path == "/set-scale" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let rawScale = obj["scale"] as? Double, rawScale.isFinite else {
                return (400, Data("{\"ok\":false}".utf8))
            }
            var applied = 1.0
            DispatchQueue.main.sync {
                self.setScale(rawScale)
                applied = self.config.scale
            }
            let resp = (try? JSONSerialization.data(withJSONObject: ["ok": true, "scale": round(applied * 100) / 100])) ?? Data("{\"ok\":true}".utf8)
            return (200, resp)
        }

        if method == "POST" && path == "/set-level" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let rawMode = obj["mode"] as? String,
                  let mode = PetWindowLevelMode(rawValue: rawMode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) else {
                return (400, Data("{\"ok\":false,\"error\":\"mode must be topmost|floating|normal\"}".utf8))
            }
            var appliedLevel = 0
            DispatchQueue.main.sync {
                self.setWindowLevelMode(mode)
                appliedLevel = self.petPanel.level.rawValue
            }
            let resp = (try? JSONSerialization.data(withJSONObject: ["ok": true, "windowLevelMode": mode.rawValue, "windowLevel": appliedLevel])) ?? Data("{\"ok\":true}".utf8)
            return (200, resp)
        }

        if method == "POST" && path == "/reset-position" {
            let result: (origin: NSPoint, visible: Bool) = DispatchQueue.main.sync {
                let origin = self.resetPetPosition()
                return (origin, self.config.visible && !self.hiddenByFullscreen)
            }
            let payload: [String: Any] = [
                "ok": true,
                "petOrigin": ["x": Double(result.origin.x), "y": Double(result.origin.y)],
                "visible": result.visible
            ]
            guard let data = try? JSONSerialization.data(withJSONObject: payload) else {
                return (500, Data("{\"ok\":false}".utf8))
            }
            return (200, data)
        }

        if method == "POST" && path == "/clear-alerts" {
            DispatchQueue.main.async { [weak self] in
                self?.clearReadyTasks()
            }
            return (200, Data("{\"ok\":true}".utf8))
        }

        if method == "POST" && path == "/reconcile" {
            let stats = self.runLocalReconcileSync()
            let data = (try? JSONSerialization.data(withJSONObject: stats)) ?? Data("{\"ok\":true}".utf8)
            return (200, data)
        }

        if method == "POST" && path == "/clear-all" {
            DispatchQueue.main.async { [weak self] in
                self?.clearAllTasks()
            }
            return (200, Data("{\"ok\":true}".utf8))
        }

        if method == "POST" && path == "/dismiss" {
            guard let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
                  let cid = obj["conversationId"] as? String, !cid.isEmpty else {
                return (400, Data("{\"ok\":false}".utf8))
            }
            DispatchQueue.main.async { [weak self] in
                self?.dismissTask(cid)
            }
            return (200, Data("{\"ok\":true}".utf8))
        }

        if method == "POST" && path == "/toggle" {
            DispatchQueue.main.async { [weak self] in
                self?.toggleVisibility()
            }
            return (200, Data("{\"ok\":true}".utf8))
        }

        if method == "POST" && path == "/open-card" {
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                self.config.visible = true
                self.hiddenByFullscreen = false
                self.applyVisibility()
                self.showCardPanel(manual: true)
            }
            return (200, Data("{\"ok\":true}".utf8))
        }

        if method == "POST" && path == "/ax-probe" {
            var query = ""
            if !body.isEmpty,
               let obj = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
               let q = obj["query"] as? String {
                query = q.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            var pid: pid_t? = nil
            DispatchQueue.main.sync {
                pid = self.findAntigravityApp()?.processIdentifier
            }
            let report = self.probeAntigravityAX(pid: pid, query: query)
            let data = (try? JSONSerialization.data(withJSONObject: report)) ?? Data("{\"ok\":false}".utf8)
            return (200, data)
        }

        return (404, Data("{\"ok\":false}".utf8))
    }

    // MARK: State Ingestion & Arbitration

    private func ingestStateUpdate(
        cid: String,
        project: String,
        title: String,
        titleIsReal: Bool = false,
        state: TaskState,
        detail: String,
        isSubagent: Bool,
        isBtw: Bool? = nil,
        parentId: String? = nil,
        parentTitle: String? = nil,
        updatedAt: Date = Date(),
        silent: Bool = false
    ) {
        lastActivityTime = Date()
        let prev = tasks[cid]

        if !silent && dismissedAt.removeValue(forKey: cid) != nil {
            saveDismissedMap(dismissedAt)
        }

        if state == .idle || isSubagent {
            tasks.removeValue(forKey: cid)
            saveTasks(tasks)
            refreshCardContents()
            syncPetVisuals()
            syncAdaptiveTimers()
            if summaryCounts().alerts == 0 && !cardManuallyOpened {
                hideCardPanel()
            }
            return
        }

        let effectiveState: TaskState = state
        let isFreshAlert = !silent && effectiveState.isAlert && (prev?.state != effectiveState || prev?.detail != detail)

        // Always adopt a fresh real title (so renames like "Pet plug" propagate immediately),
        // but never overwrite a real title with a fallback prompt snippet.
        let prevHadReal = (prev?.titleIsReal == true) && !(prev?.title.isEmpty ?? true)
        let resolvedTitle: String
        let resolvedIsReal: Bool
        if titleIsReal && !title.isEmpty {
            resolvedTitle = title
            resolvedIsReal = true
        } else if prevHadReal {
            resolvedTitle = prev!.title
            resolvedIsReal = true
        } else if !title.isEmpty {
            resolvedTitle = title
            resolvedIsReal = false
        } else {
            resolvedTitle = prev?.title ?? ""
            resolvedIsReal = prev?.titleIsReal ?? false
        }

        let resolvedIsBtw = isBtw ?? (prev?.isBtw ?? false)
        let resolvedParentId = resolvedIsBtw ? ((parentId?.isEmpty == false ? parentId! : (prev?.parentId ?? ""))) : ""
        let resolvedParentTitle = resolvedIsBtw ? ((parentTitle?.isEmpty == false ? parentTitle! : (prev?.parentTitle ?? ""))) : ""
        let resolvedProject = !project.isEmpty ? project : (prev?.project ?? "")

        if !isSubagent {
            recentMeta[cid] = (
                title: resolvedTitle,
                project: resolvedProject,
                isBtw: resolvedIsBtw,
                parentId: resolvedParentId,
                parentTitle: resolvedParentTitle
            )
        }

        let record = TaskRecord(
            conversationId: cid,
            project: resolvedProject,
            title: resolvedTitle,
            titleIsReal: resolvedIsReal,
            state: effectiveState,
            detail: detail,
            isSubagent: false,
            isBtw: resolvedIsBtw,
            parentId: resolvedParentId,
            parentTitle: resolvedParentTitle,
            updatedAt: updatedAt,
            unreadAlert: effectiveState.isAlert ? true : false
        )
        tasks[cid] = record
        saveTasks(tasks)
        refreshCardContents()
        syncPetVisuals()
        syncAdaptiveTimers()

        if isFreshAlert {
            // Never auto-pop the frosted card when a task simply finishes (.ready); user clicks badge manually.
            // Only auto-pop on blocking urgent alerts (.needs_input / .error) when explicitly enabled.
            let shouldAutoPop = config.autoPopOnUrgent && (effectiveState == .needs_input || effectiveState == .error)
            if shouldAutoPop && config.visible && !hiddenByFullscreen {
                showCardPanel(manual: false)
            }
            postSilentBanner(for: record)
        }
    }

    // MARK: Local Truth Reconciler (72h Recovery, Live Rename Sync, BTW <-> Main Migration, View Sync)

    private func triggerLocalReconcileAsync() {
        if reconcileInFlight { return }
        reconcileInFlight = true
        reconcileQueue.async { [weak self] in
            autoreleasepool {
                let snap = LocalTruthScanner.scanSnapshot()
                let windowSec: TimeInterval = 72 * 3600
                var candidateIds = Set<String>()
                for (cid, ann) in snap.mainAnns where !ann.archived { candidateIds.insert(cid) }
                for (cid, row) in snap.dbRows where row.parentId.isEmpty {
                    if snap.mainAnns[cid]?.archived != true { candidateIds.insert(cid) }
                }
                for (cid, btw) in snap.btwAnns where !btw.parentArchived { candidateIds.insert(cid) }

                var tails: [String: TranscriptTailInfo] = [:]
                for cid in candidateIds {
                    if let info = LocalTruthScanner.inspectTranscript(cid: cid, maxAgeSeconds: windowSec) {
                        tails[cid] = info
                    }
                }

                DispatchQueue.main.async { [weak self] in
                    guard let self = self else { return }
                    _ = self.applyLocalTruthSnapshot(snap, tails: tails)
                    self.reconcileInFlight = false
                }
            }
        }
    }

    private func runLocalReconcileSync() -> [String: Any] {
        let snap = LocalTruthScanner.scanSnapshot()
        let windowSec: TimeInterval = 72 * 3600
        var candidateIds = Set<String>()
        for (cid, ann) in snap.mainAnns where !ann.archived { candidateIds.insert(cid) }
        for (cid, row) in snap.dbRows where row.parentId.isEmpty {
            if snap.mainAnns[cid]?.archived != true { candidateIds.insert(cid) }
        }
        for (cid, btw) in snap.btwAnns where !btw.parentArchived { candidateIds.insert(cid) }

        var tails: [String: TranscriptTailInfo] = [:]
        for cid in candidateIds {
            if let info = LocalTruthScanner.inspectTranscript(cid: cid, maxAgeSeconds: windowSec) {
                tails[cid] = info
            }
        }
        var summary: [String: Any] = ["ok": true]
        DispatchQueue.main.sync {
            summary = self.applyLocalTruthSnapshot(snap, tails: tails)
        }
        return summary
    }

    private func applyLocalTruthSnapshot(_ snap: LocalTruthSnapshot, tails: [String: TranscriptTailInfo]) -> [String: Any] {
        let now = Date().timeIntervalSince1970
        var changed = false
        var dismissedChanged = false
        var recovered = 0
        var migrated = 0
        var syncedRead = 0
        var prunedGhosts = 0

        let isGenuinelyWaiting: (TranscriptTailInfo, Bool, DbRowInfo?, BtwAnnInfo?) -> Bool = { tail, isMain, dbRow, btw in
            guard !tail.pendingToolName.isEmpty else { return false }
            // Main conversations with IDLE & fully-idle summary DB have already dismissed or completed the prompt.
            if isMain, let row = dbRow, row.status == "CASCADE_RUN_STATUS_IDLE" && !row.notFullyIdle {
                return false
            }
            // Per-conversation steps DB ground truth: 9 = WAITING, 6 = CANCELLED/closed, 3 = DONE, 2 = RUNNING.
            if let st = tail.lastStepStatus {
                if st == 6 { return false }
                if st != 9 && (now - tail.mtime) >= 4.0 { return false }
            }
            // Option A: If user discussed in BTW and then returned to parent Main for subsequent turns,
            // treat the older BTW waiting prompt as superseded once parent Main progressed past it.
            if !isMain, let b = btw, let parentTail = tails[b.parentId], parentTail.mtime > tail.mtime + 30.0 {
                let parentRow = snap.dbRows[b.parentId]
                let parentProgressed = (parentTail.lastType == "USER_INPUT")
                    || (parentRow?.status == "CASCADE_RUN_STATUS_IDLE" && parentRow?.notFullyIdle == false)
                if parentProgressed {
                    return false
                }
            }
            return true
        }

        // Build parent -> children map once for descendant liveness checks on suspended (not_fully_idle) conversations
        var childrenByParent: [String: [String]] = [:]
        for (_, row) in snap.dbRows where !row.parentId.isEmpty {
            childrenByParent[row.parentId, default: []].append(row.cid)
        }
        let suspendedWindow: TimeInterval = 12 * 3600
        func suspendedActivity(_ rootCid: String, _ rootRow: DbRowInfo) -> (active: Bool, hasRunningDescendant: Bool, treeLastActivity: TimeInterval) {
            if !rootRow.parentId.isEmpty || rootRow.killed || rootRow.status != "CASCADE_RUN_STATUS_IDLE" || !rootRow.notFullyIdle {
                return (false, false, 0)
            }
            if snap.mainAnns[rootCid]?.archived == true {
                return (false, false, 0)
            }
            var maxTs = max(rootRow.lastModifiedTime, tails[rootCid]?.mtime ?? 0)
            var hasRunningDesc = false
            var stack = childrenByParent[rootCid] ?? []
            var seen: Set<String> = [rootCid]
            while let childId = stack.popLast() {
                if !seen.insert(childId).inserted { continue }
                if let childRow = snap.dbRows[childId], !childRow.killed {
                    if childRow.lastModifiedTime > maxTs {
                        maxTs = childRow.lastModifiedTime
                    }
                    if childRow.status == "CASCADE_RUN_STATUS_RUNNING" {
                        hasRunningDesc = true
                    }
                }
                if let nested = childrenByParent[childId] {
                    stack.append(contentsOf: nested)
                }
            }
            let fresh = hasRunningDesc || (maxTs > 0 && (now - maxTs) <= suspendedWindow)
            return (fresh, hasRunningDesc, maxTs)
        }

        // 1) Update / validate existing tracked tasks (renames, BTW <-> Main promotion, ghost pruning, view sync)
        for (cid, var t) in tasks {
            // Drop internal subagents immediately
            if let row = snap.dbRows[cid], !row.parentId.isEmpty {
                tasks.removeValue(forKey: cid)
                changed = true
                prunedGhosts += 1
                continue
            }
            if let tail = tails[cid], tail.isSystemSubagent {
                tasks.removeValue(forKey: cid)
                changed = true
                prunedGhosts += 1
                continue
            }

            // Authoritative Main vs BTW classification
            let isMainInTruth = (snap.mainAnns[cid] != nil) || (snap.dbRows[cid]?.parentId.isEmpty == true)
            let btwInfo = snap.btwAnns[cid]

            if isMainInTruth {
                if snap.mainAnns[cid]?.archived == true {
                    tasks.removeValue(forKey: cid)
                    changed = true
                    prunedGhosts += 1
                    continue
                }
                // Detect BTW -> Main promotion!
                if t.isBtwThread {
                    t.isBtw = false
                    t.parentId = ""
                    t.parentTitle = ""
                    migrated += 1
                    changed = true
                }
                let freshTitle = !(snap.mainAnns[cid]?.title ?? "").isEmpty
                    ? snap.mainAnns[cid]!.title
                    : (snap.dbRows[cid]?.title ?? "")
                if !freshTitle.isEmpty && (t.title != freshTitle || t.titleIsReal != true) {
                    t.title = freshTitle
                    t.titleIsReal = true
                    changed = true
                }
                if let dbProj = snap.dbRows[cid]?.project, !dbProj.isEmpty, t.project != dbProj {
                    t.project = dbProj
                    changed = true
                }
            } else if let btw = btwInfo {
                if btw.parentArchived {
                    tasks.removeValue(forKey: cid)
                    changed = true
                    prunedGhosts += 1
                    continue
                }
                if !t.isBtwThread || t.parentId != btw.parentId || t.parentTitle != btw.parentTitle {
                    t.isBtw = true
                    t.parentId = btw.parentId
                    t.parentTitle = btw.parentTitle
                    changed = true
                }
                if !btw.title.isEmpty && (t.title != btw.title || t.titleIsReal != true) {
                    t.title = btw.title
                    t.titleIsReal = true
                    changed = true
                }
                if t.project.isEmpty, let pProj = snap.dbRows[btw.parentId]?.project, !pProj.isEmpty {
                    t.project = pProj
                    changed = true
                }
            } else {
                // Neither in main truth nor in BTW truth: prune ghosts (or promoted-to-new-id orphaned BTW)
                let ageSinceUpdate = now - t.updatedAt.timeIntervalSince1970
                if !snap.brainIds.contains(cid) && ageSinceUpdate > 25 {
                    tasks.removeValue(forKey: cid)
                    changed = true
                    prunedGhosts += 1
                    continue
                }
                if t.isBtwThread && ageSinceUpdate > 15 {
                    tasks.removeValue(forKey: cid)
                    changed = true
                    prunedGhosts += 1
                    continue
                }
            }

            // Reconcile state against transcript tail, step DB, & summary DB status
            let tail = tails[cid]
            let dbRow = snap.dbRows[cid]
            let ann = snap.mainAnns[cid]

            if let tail = tail, isGenuinelyWaiting(tail, isMainInTruth, dbRow, btwInfo) {
                // Ground-truth active blocking interaction (ask_question / ask_permission / request_feedback)
                if t.state != .needs_input {
                    t.state = .needs_input
                    t.detail = tail.pendingQuestion
                    t.updatedAt = Date(timeIntervalSince1970: tail.mtime)
                    t.unreadAlert = true
                    changed = true
                } else if !tail.pendingQuestion.isEmpty && (t.detail.isEmpty || (t.detail == "等待你做选择" && tail.pendingQuestion != "等待你做选择")) {
                    t.detail = tail.pendingQuestion
                    changed = true
                }
            } else if t.state == .needs_input {
                // Prompt is no longer genuinely waiting (user answered, dismissed/cancelled prompt,
                // completed a follow-up turn, or returned to parent Main past an older BTW).
                if let tail = tail {
                    let resumedNewer = tail.mtime > (t.updatedAt.timeIntervalSince1970 + 1.0)
                    let isRunningNow = (tail.lastType == "USER_INPUT" && tail.pendingToolName.isEmpty)
                        || (resumedNewer && dbRow?.status == "CASCADE_RUN_STATUS_RUNNING")
                    if isRunningNow {
                        t.state = .running
                        t.detail = "已收到确认，继续处理"
                        t.updatedAt = Date(timeIntervalSince1970: tail.mtime)
                        t.unreadAlert = false
                        changed = true
                    } else if tail.pendingToolName.isEmpty && tail.lastType == "PLANNER_RESPONSE" && !tail.lastHasToolCalls && resumedNewer {
                        let viewedAfter = !t.isBtwThread && ((ann?.lastUserViewTime ?? 0) >= (tail.mtime - 1.0))
                        if viewedAfter || (now - tail.mtime) > 14400 {
                            tasks.removeValue(forKey: cid)
                            syncedRead += 1
                            changed = true
                            continue
                        } else {
                            t.state = .ready
                            t.detail = "已完成，等你继续指示"
                            t.updatedAt = Date(timeIntervalSince1970: tail.mtime)
                            t.unreadAlert = true
                            changed = true
                        }
                    } else if (now - t.updatedAt.timeIntervalSince1970) >= 3.0 {
                        // Prompt was closed/cancelled (step status=6 / DB IDLE) or BTW was superseded by parent Main.
                        tasks.removeValue(forKey: cid)
                        syncedRead += 1
                        changed = true
                        continue
                    }
                } else if isMainInTruth, let row = dbRow, row.status == "CASCADE_RUN_STATUS_IDLE" && !row.notFullyIdle {
                    tasks.removeValue(forKey: cid)
                    syncedRead += 1
                    changed = true
                    continue
                }
            } else if t.state == .ready && !t.isBtwThread {
                // Exact Antigravity view timestamp sync: user viewed this conversation after last reply!
                if let ann = ann, ann.lastUserViewTime > 0 {
                    let refTime = max(tail?.mtime ?? 0, t.updatedAt.timeIntervalSince1970)
                    if ann.lastUserViewTime >= refTime - 1.0 && (now - t.updatedAt.timeIntervalSince1970) >= 2.0 {
                        tasks.removeValue(forKey: cid)
                        changed = true
                        syncedRead += 1
                        continue
                    }
                }
            } else if (t.state == .running || t.state == .background) && !t.isBtwThread {
                // Catch missed Stop hook or suspended background handoff when SQLite confirms IDLE
                if let row = dbRow, row.status == "CASCADE_RUN_STATUS_IDLE" {
                    let ageSinceHook = now - t.updatedAt.timeIntervalSince1970
                    if t.state == .background || ageSinceHook > 10.0 {
                        if row.notFullyIdle {
                            let info = suspendedActivity(cid, row)
                            if info.active {
                                let targetDetail = info.hasRunningDescendant ? "子任务后台运行中" : "长期挂起中"
                                if t.state != .background || t.detail != targetDetail {
                                    t.state = .background
                                    t.detail = targetDetail
                                    t.unreadAlert = false
                                    changed = true
                                }
                            } else {
                                tasks.removeValue(forKey: cid)
                                prunedGhosts += 1
                                changed = true
                                continue
                            }
                        } else {
                            let refMtime = tail?.mtime ?? t.updatedAt.timeIntervalSince1970
                            let viewedAfter = (ann?.lastUserViewTime ?? 0) >= (refMtime - 1.0)
                            if viewedAfter || (now - refMtime) > 14400 {
                                tasks.removeValue(forKey: cid)
                                syncedRead += 1
                                changed = true
                                continue
                            } else if (dismissedAt[cid] ?? 0) < refMtime {
                                t.state = .ready
                                t.detail = "已完成，等你继续指示"
                                t.updatedAt = Date(timeIntervalSince1970: refMtime)
                                t.unreadAlert = true
                                changed = true
                            } else {
                                tasks.removeValue(forKey: cid)
                                changed = true
                                continue
                            }
                        }
                    }
                } else if t.state == .background, let row = dbRow, row.status == "CASCADE_RUN_STATUS_RUNNING" {
                    t.state = .running
                    t.detail = "运行中"
                    t.updatedAt = Date()
                    changed = true
                }
            } else if (t.state == .running || t.state == .background) && t.isBtwThread {
                // For BTW threads (not in SQLite), catch missed Stop hook after 90s idle on plain PLANNER_RESPONSE
                if let tail = tail, tail.lastType == "PLANNER_RESPONSE", !tail.lastHasToolCalls,
                   (now - tail.mtime) > 90.0, (now - t.updatedAt.timeIntervalSince1970) > 20.0 {
                    if (now - tail.mtime) > 14400 || (dismissedAt[cid] ?? 0) >= tail.mtime {
                        tasks.removeValue(forKey: cid)
                        changed = true
                        continue
                    } else {
                        t.state = .ready
                        t.detail = "已完成，等你继续指示"
                        t.updatedAt = Date(timeIntervalSince1970: tail.mtime)
                        t.unreadAlert = true
                        changed = true
                    }
                }
            }

            tasks[cid] = t
        }

        // 2) Recover missing active or waiting conversations from last 72h (Main + BTW)
        for (cid, tail) in tails {
            if tail.isSystemSubagent { continue }
            if tasks[cid] != nil { continue }

            // Respect explicit manual dismiss until genuine newer transcript activity occurs
            if let dTime = dismissedAt[cid] {
                if tail.mtime <= dTime + 1.0 {
                    continue
                } else {
                    dismissedAt.removeValue(forKey: cid)
                    dismissedChanged = true
                }
            }

            let isMain = (snap.mainAnns[cid] != nil) || (snap.dbRows[cid]?.parentId.isEmpty == true)
            let btw = snap.btwAnns[cid]
            if !isMain && btw == nil { continue }
            if isMain && snap.mainAnns[cid]?.archived == true { continue }
            if !isMain && btw?.parentArchived == true { continue }

            let dbRow = snap.dbRows[cid]
            let ann = snap.mainAnns[cid]

            var recoveredState: TaskState? = nil
            var recoveredDetail = ""

            if isGenuinelyWaiting(tail, isMain, dbRow, btw) {
                recoveredState = .needs_input
                recoveredDetail = tail.pendingQuestion
            } else if isMain, let row = dbRow {
                if row.status == "CASCADE_RUN_STATUS_RUNNING" {
                    let age = now - tail.mtime
                    recoveredState = .running
                    recoveredDetail = age < 300 ? "运行中" : "长时间运行中"
                } else if !row.notFullyIdle, (now - tail.mtime) < 3600 {
                    // Recently finished Main conversation not yet viewed in Antigravity
                    let viewedAfter = (ann?.lastUserViewTime ?? 0) >= (tail.mtime - 1.0)
                    if !viewedAfter && tail.lastType == "PLANNER_RESPONSE" && !tail.lastHasToolCalls {
                        recoveredState = .ready
                        recoveredDetail = "已完成，等你继续指示"
                    }
                }
            } else if let _ = btw {
                // Active BTW edited in the last 90s with tool activity -> running
                if (now - tail.mtime) < 90 && (tail.lastType == "GENERIC" || tail.lastHasToolCalls || tail.lastType == "USER_INPUT") {
                    recoveredState = .running
                    recoveredDetail = "BTW 处理中"
                }
            }

            guard let st = recoveredState else { continue }

            let title: String
            let titleIsReal: Bool
            let project: String
            let isBtwFlag: Bool
            let parentId: String
            let parentTitle: String

            if isMain {
                let real = !(ann?.title ?? "").isEmpty ? ann!.title : (dbRow?.title ?? "")
                title = !real.isEmpty ? real : tail.firstUserPrompt
                titleIsReal = !real.isEmpty
                project = dbRow?.project ?? ""
                isBtwFlag = false
                parentId = ""
                parentTitle = ""
            } else {
                let b = btw!
                title = !b.title.isEmpty ? b.title : tail.firstUserPrompt
                titleIsReal = !b.title.isEmpty
                project = snap.dbRows[b.parentId]?.project ?? ""
                isBtwFlag = true
                parentId = b.parentId
                parentTitle = b.parentTitle
            }

            tasks[cid] = TaskRecord(
                conversationId: cid,
                project: project,
                title: title,
                titleIsReal: titleIsReal,
                state: st,
                detail: recoveredDetail,
                isSubagent: false,
                isBtw: isBtwFlag,
                parentId: parentId,
                parentTitle: parentTitle,
                updatedAt: Date(timeIntervalSince1970: tail.mtime),
                unreadAlert: st.isAlert
            )
            recovered += 1
            changed = true
        }

        // 2b) Selectively recover genuinely active long-running suspended conversations (not_fully_idle=1)
        //     whose root or descendant subagent tree was active within the last 12h (or has a running child).
        var suspendedCandidates: [(cid: String, row: DbRowInfo, hasRunningDesc: Bool, treeTs: TimeInterval)] = []
        for (cid, row) in snap.dbRows {
            if tasks[cid] != nil || !row.parentId.isEmpty { continue }
            let info = suspendedActivity(cid, row)
            if !info.active { continue }
            let rootTs = max(row.lastModifiedTime, tails[cid]?.mtime ?? 0)
            if let dTime = dismissedAt[cid], rootTs <= dTime + 1.0 {
                continue
            }
            suspendedCandidates.append((cid, row, info.hasRunningDescendant, info.treeLastActivity))
        }
        suspendedCandidates.sort { $0.treeTs > $1.treeTs }
        let existingBgCount = tasks.values.filter { $0.state == .background }.count
        let bgRoom = max(0, 6 - existingBgCount)
        for item in suspendedCandidates.prefix(bgRoom) {
            let ann = snap.mainAnns[item.cid]
            let tail = tails[item.cid]
            let realTitle = !(ann?.title ?? "").isEmpty ? ann!.title : item.row.title
            let fallbackTitle = !realTitle.isEmpty ? realTitle : (tail?.firstUserPrompt ?? "")
            let rootTs = max(item.row.lastModifiedTime, tail?.mtime ?? 0)
            tasks[item.cid] = TaskRecord(
                conversationId: item.cid,
                project: item.row.project,
                title: fallbackTitle,
                titleIsReal: !realTitle.isEmpty,
                state: .background,
                detail: item.hasRunningDesc ? "子任务后台运行中" : "长期挂起中",
                isSubagent: false,
                isBtw: false,
                parentId: "",
                parentTitle: "",
                updatedAt: Date(timeIntervalSince1970: rootTs > 0 ? rootTs : now),
                unreadAlert: false
            )
            recovered += 1
            changed = true
        }

        if dismissedChanged {
            saveDismissedMap(dismissedAt)
        }

        // Sync advisor fallback & recent titles from local truth (zero extra disk I/O)
        latestTruthSnap = snap
        var advisorChanged = false
        for cid in Array(advisorSnapshots.keys) {
            let isSubInDb = (snap.dbRows[cid]?.parentId.isEmpty == false) && (snap.btwAnns[cid] == nil)
            let isSysSub = (tails[cid]?.isSystemSubagent == true)
            let isTrackedUserConv = (snap.mainAnns[cid] != nil)
                || (snap.btwAnns[cid] != nil)
                || (snap.dbRows[cid]?.parentId.isEmpty == true)
                || (tasks[cid] != nil)
            if isSubInDb || isSysSub || !isTrackedUserConv {
                advisorSnapshots.removeValue(forKey: cid)
                advisorChanged = true
            }
        }
        for (cid, tail) in tails {
            if tail.isSystemSubagent { continue }
            let isMain = (snap.mainAnns[cid] != nil) || (snap.dbRows[cid]?.parentId.isEmpty == true)
            let btw = snap.btwAnns[cid]
            if !isMain && btw == nil { continue }
            if isMain && snap.mainAnns[cid]?.archived == true { continue }
            if !isMain && btw?.parentArchived == true { continue }

            let resolvedTitle: String
            let resolvedProject: String
            let resolvedIsBtw: Bool
            let resolvedParentId: String
            let resolvedParentTitle: String
            if isMain {
                let real = !(snap.mainAnns[cid]?.title ?? "").isEmpty ? snap.mainAnns[cid]!.title : (snap.dbRows[cid]?.title ?? "")
                resolvedTitle = !real.isEmpty ? real : tail.firstUserPrompt
                resolvedProject = snap.dbRows[cid]?.project ?? ""
                resolvedIsBtw = false
                resolvedParentId = ""
                resolvedParentTitle = ""
            } else {
                let b = btw!
                resolvedTitle = !b.title.isEmpty ? b.title : tail.firstUserPrompt
                resolvedProject = snap.dbRows[b.parentId]?.project ?? ""
                resolvedIsBtw = true
                resolvedParentId = b.parentId
                resolvedParentTitle = b.parentTitle
            }
            recentMeta[cid] = (resolvedTitle, resolvedProject, resolvedIsBtw, resolvedParentId, resolvedParentTitle)

            if tail.ctxTokens > 0 {
                let existing = advisorSnapshots[cid]
                let compacted = (existing != nil && tail.ctxTokens < 100_000 && existing!.ctxTokens >= 150_000)
                let newerOnDisk = (existing == nil) || (tail.mtime > existing!.updatedAt.timeIntervalSince1970 + 8.0) || compacted
                if newerOnDisk {
                    let sev: String
                    let tip: String
                    if tail.ctxTokens >= 300_000 {
                        sev = "crit"
                        tip = "上下文 \(formatCtxTokens(tail.ctxTokens)) 进入重度区 · 建议立即生成交接卡"
                    } else if tail.ctxTokens >= 200_000 {
                        sev = "warn"
                        tip = "上下文已过 200K（\(formatCtxTokens(tail.ctxTokens))）· 建议 /compact 或交接卡"
                    } else if tail.ctxTokens >= 150_000 {
                        sev = "info"
                        tip = "上下文 \(formatCtxTokens(tail.ctxTokens)) 接近 200K · 可找节点做 /compact"
                    } else {
                        sev = (compacted || existing == nil) ? "ok" : existing!.severity
                        tip = (compacted || existing == nil) ? "" : existing!.summaryTip
                    }
                    let updated = AdvisorSnapshot(
                        conversationId: cid,
                        isBtw: resolvedIsBtw,
                        ctxTokens: tail.ctxTokens,
                        maxCtxTokens: existing?.maxCtxTokens ?? 0,
                        cacheRate: tail.cacheRate,
                        currentModel: existing?.currentModel ?? tail.modelSlug,
                        currentTier: existing?.currentTier ?? "balanced",
                        recTier: existing?.recTier ?? "balanced",
                        recLabel: existing?.recLabel ?? "",
                        tierDiff: existing?.tierDiff ?? 0,
                        severity: sev,
                        summaryTip: tip,
                        updatedAt: Date(timeIntervalSince1970: tail.mtime)
                    )
                    if advisorSnapshots[cid] != updated {
                        advisorSnapshots[cid] = updated
                        advisorChanged = true
                    }
                }
            }
        }
        if advisorChanged {
            saveAdvisors(advisorSnapshots)
            changed = true
        }

        if changed {
            saveTasks(tasks)
            refreshCardContents()
            syncPetVisuals()
        }
        syncAdaptiveTimers()

        return [
            "ok": true,
            "recovered": recovered,
            "migratedBtwToMain": migrated,
            "syncedViewedReady": syncedRead,
            "prunedGhosts": prunedGhosts,
            "totalTasks": tasks.count
        ]
    }

    func orderedTasks() -> [TaskRecord] {
        return tasks.values
            .filter { $0.state != .idle }
            .sorted { a, b in
                if a.state.priority != b.state.priority {
                    return a.state.priority < b.state.priority
                }
                return a.updatedAt > b.updatedAt
            }
    }

    func summaryCounts() -> (alerts: Int, ready: Int, active: Int, running: Int, hasNeedsInput: Bool, hasError: Bool) {
        var alerts = 0
        var ready = 0
        var active = 0
        var running = 0
        var hasNeedsInput = false
        var hasError = false
        for t in tasks.values {
            if t.state.isAlert {
                alerts += 1
                if t.state == .needs_input { hasNeedsInput = true }
                if t.state == .error { hasError = true }
                if t.state == .ready { ready += 1 }
            } else if t.state.isActiveWork {
                active += 1
                if t.state == .running { running += 1 }
            }
        }
        return (alerts, ready, active, running, hasNeedsInput, hasError)
    }

    func effectiveVisualState() -> String {
        let ordered = orderedTasks()
        if let top = ordered.first {
            return top.state.rawValue
        }
        if Date().timeIntervalSince(lastActivityTime) > 180 {
            return "sleep"
        }
        return "idle"
    }

    private func updateFullscreenVisibilityIfNeeded() {
        if config.autoHideFullscreen {
            let fs = isFrontmostAppFullscreenOnPetScreen()
            if fs != hiddenByFullscreen {
                hiddenByFullscreen = fs
                applyVisibility()
            }
        } else if hiddenByFullscreen {
            hiddenByFullscreen = false
            applyVisibility()
        }
    }

    private func runHygieneAndFullscreenCheck() {
        let now = Date()
        var changed = false
        for (cid, t) in tasks {
            let age = now.timeIntervalSince(t.updatedAt)
            if t.state == .background && age > 259200 {
                tasks.removeValue(forKey: cid)
                changed = true
            } else if t.state == .running && age > 7200 {
                tasks.removeValue(forKey: cid)
                changed = true
            } else if t.state == .ready && age > 14400 {
                tasks.removeValue(forKey: cid)
                changed = true
            } else if (t.state == .needs_input || t.state == .error) && age > 86400 {
                tasks.removeValue(forKey: cid)
                changed = true
            }
        }
        if changed {
            saveTasks(tasks)
            refreshCardContents()
        }

        syncViewedReadyTasks()
        updateFullscreenVisibilityIfNeeded()
        syncPetVisuals()
        syncAdaptiveTimers()
    }

    private func currentAntigravityWindowTitle(pid: pid_t) -> String {
        let appElem = AXUIElementCreateApplication(pid)
        guard let win = findPrimaryAntigravityWindow(appElem) else { return "" }
        return axString(win, kAXTitleAttribute as String)
    }

    /// Automatically clears finished (.ready) tasks once the user actively views that
    /// conversation directly in Antigravity's left sidebar for ~2.4 seconds (2 hygiene ticks).
    /// Never auto-clears blocking .needs_input or .error alerts.
    private func syncViewedReadyTasks() {
        guard AXIsProcessTrusted() else {
            activeViewDwellCid = ""
            activeViewDwellTicks = 0
            return
        }
        let readyTasks = tasks.values.filter { $0.state == .ready }
        if readyTasks.isEmpty {
            activeViewDwellCid = ""
            activeViewDwellTicks = 0
            return
        }
        guard let frontApp = NSWorkspace.shared.frontmostApplication,
              frontApp.bundleIdentifier == "com.google.antigravity" else {
            activeViewDwellCid = ""
            activeViewDwellTicks = 0
            return
        }
        if let anyInput = CGEventType(rawValue: ~0) {
            let idleSec = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInput)
            if idleSec > 15.0 {
                activeViewDwellCid = ""
                activeViewDwellTicks = 0
                return
            }
        }

        let winTitle = currentAntigravityWindowTitle(pid: frontApp.processIdentifier)
        if winTitle.isEmpty {
            activeViewDwellCid = ""
            activeViewDwellTicks = 0
            return
        }

        let now = Date()
        var matchedCid: String? = nil
        for t in readyTasks {
            if now.timeIntervalSince(t.updatedAt) < 2.5 { continue }
            let q = cleanSearchQuery(for: t)
            if q.isEmpty { continue }
            if textMatchesQuery(winTitle, queryLower: q.lowercased()) {
                matchedCid = t.conversationId
                break
            }
        }

        guard let cid = matchedCid else {
            activeViewDwellCid = ""
            activeViewDwellTicks = 0
            return
        }

        if activeViewDwellCid == cid {
            activeViewDwellTicks += 1
        } else {
            activeViewDwellCid = cid
            activeViewDwellTicks = 1
        }

        if activeViewDwellTicks >= 2 {
            tasks.removeValue(forKey: cid)
            activeViewDwellCid = ""
            activeViewDwellTicks = 0
            saveTasks(tasks)
            refreshCardContents()
            syncPetVisuals()
            syncAdaptiveTimers()
            if summaryCounts().alerts == 0 && !cardManuallyOpened {
                hideCardPanel()
            }
        }
    }

    private func isFrontmostAppFullscreenOnPetScreen() -> Bool {
        guard let frontApp = NSWorkspace.shared.frontmostApplication else { return false }
        if frontApp.processIdentifier == ProcessInfo.processInfo.processIdentifier { return false }
        // Never hide Desk Pet when Antigravity itself is in fullscreen or maximized mode!
        if frontApp.bundleIdentifier == "com.google.antigravity" ||
            (frontApp.localizedName?.localizedCaseInsensitiveContains("Antigravity") ?? false) {
            return false
        }
        let petMid = NSPoint(x: petPanel.frame.midX, y: petPanel.frame.midY)
        let screen = NSScreen.screens.first(where: { $0.frame.contains(petMid) }) ?? NSScreen.main
        guard let targetScreen = screen else { return false }

        // Convert screen frame to CGWindow coordinate space (top-left origin of primary screen)
        guard let primary = NSScreen.screens.first else { return false }
        let sf = targetScreen.frame
        let cgScreenY = primary.frame.height - (sf.origin.y + sf.height)
        let cgScreenRect = CGRect(x: sf.origin.x, y: cgScreenY, width: sf.width, height: sf.height)

        // When Accessibility is trusted, verify true macOS native fullscreen (AXFullScreen == true)
        // so normal maximized windows on external displays never falsely hide Desk Pet.
        if AXIsProcessTrusted() {
            let appElem = AXUIElementCreateApplication(frontApp.processIdentifier)
            var winRef: CFTypeRef?
            let gotFocused = AXUIElementCopyAttributeValue(appElem, kAXFocusedWindowAttribute as CFString, &winRef) == .success
            if !gotFocused {
                _ = AXUIElementCopyAttributeValue(appElem, kAXMainWindowAttribute as CFString, &winRef)
            }
            if let wObj = winRef, CFGetTypeID(wObj) == AXUIElementGetTypeID() {
                let win = (wObj as! AXUIElement)
                var fsRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(win, "AXFullScreen" as CFString, &fsRef) == .success,
                   let fsNum = fsRef as? NSNumber {
                    if !fsNum.boolValue {
                        return false
                    }
                    if let fr = axFrame(win) {
                        let inter = fr.intersection(cgScreenRect)
                        return !inter.isNull && inter.width >= cgScreenRect.width * 0.90 && inter.height >= cgScreenRect.height * 0.90
                    }
                }
            }
        } else if resolvedWindowLevelMode() == .topmost {
            // In strong topmost mode without AX verification, avoid hiding on regular maximized desktop windows.
            return false
        }

        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return false
        }
        for info in list {
            guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, pid == frontApp.processIdentifier else { continue }
            let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
            if layer != 0 { continue }
            guard let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else { continue }
            let inter = rect.intersection(cgScreenRect)
            if !inter.isNull && inter.width >= cgScreenRect.width * 0.99 && inter.height >= cgScreenRect.height * 0.99 {
                return true
            }
        }
        return false
    }

    // MARK: Card Panel & Conversation Jump

    private func displayTitleForAdvisor(_ cid: String, isBtw: Bool) -> String {
        if let t = tasks[cid] {
            if t.isBtwThread, let pt = t.parentTitle, !pt.isEmpty {
                return "[\(pt)] \(t.displayTitle)"
            }
            if !t.project.isEmpty {
                return "[\(t.project)] \(t.displayTitle)"
            }
            return t.displayTitle
        }
        if let m = recentMeta[cid] {
            let base = m.title.isEmpty ? "对话 \(String(cid.prefix(8)))" : m.title
            if isBtw && !m.parentTitle.isEmpty {
                return "[\(m.parentTitle)] \(base)"
            }
            if !m.project.isEmpty {
                return "[\(m.project)] \(base)"
            }
            return base
        }
        return "对话 \(String(cid.prefix(8)))"
    }

    private func isFooterEligibleAdvisor(_ adv: AdvisorSnapshot, cutoff: TimeInterval) -> Bool {
        let cid = adv.conversationId
        let hasUserIdentity = (tasks[cid] != nil) || (recentMeta[cid] != nil)
        let dismissedTime = dismissedAt["advisor:\(cid)"] ?? 0
        let notDismissed = dismissedTime < (adv.updatedAt.timeIntervalSince1970 - 1.0)
        let hasActionableAdvice = (adv.severity != "ok") || !adv.summaryTip.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return adv.ctxTokens > 0
            && adv.updatedAt.timeIntervalSince1970 > cutoff
            && hasUserIdentity
            && notDismissed
            && hasActionableAdvice
    }

    private func footerAdvisorForTab(_ tab: CardTabMode, visibleTasks: [TaskRecord]) -> (snapshot: AdvisorSnapshot, title: String)? {
        let visibleIds = Set(visibleTasks.map { $0.conversationId })
        let cutoff = Date().timeIntervalSince1970 - 24 * 3600
        let candidates = advisorSnapshots.values
            .filter { adv in
                isFooterEligibleAdvisor(adv, cutoff: cutoff)
                    && !visibleIds.contains(adv.conversationId)
                    && (tab == .btw ? adv.isBtw : !adv.isBtw)
            }
            .sorted { a, b in
                let aHigh = (a.severity == "crit" || a.severity == "warn") ? 1 : 0
                let bHigh = (b.severity == "crit" || b.severity == "warn") ? 1 : 0
                if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
                return aHigh > bHigh
            }
        guard let pick = candidates.first else { return nil }
        return (pick, displayTitleForAdvisor(pick.conversationId, isBtw: pick.isBtw))
    }

    private func recentFooterAdvisorPayload() -> [String: Any] {
        let cutoff = Date().timeIntervalSince1970 - 24 * 3600
        guard let adv = advisorSnapshots.values
            .filter({ isFooterEligibleAdvisor($0, cutoff: cutoff) })
            .sorted(by: { $0.updatedAt > $1.updatedAt })
            .first else {
            return [:]
        }
        return [
            "conversationId": adv.conversationId,
            "title": displayTitleForAdvisor(adv.conversationId, isBtw: adv.isBtw),
            "isBtw": adv.isBtw,
            "ctxTokens": adv.ctxTokens,
            "cacheRate": adv.cacheRate,
            "currentModel": adv.currentModel,
            "recTier": adv.recTier,
            "recLabel": adv.recLabel,
            "severity": adv.severity,
            "summaryTip": adv.summaryTip
        ]
    }

    func refreshCardContents(force: Bool = false) {
        guard force || cardOpen else {
            cardNeedsRefresh = true
            return
        }
        cardNeedsRefresh = false
        let list = orderedTasks()
        let counts = summaryCounts()
        let visibleForTab = list.filter { selectedTab == .btw ? $0.isBtwThread : !$0.isBtwThread }
        let footer = footerAdvisorForTab(selectedTab, visibleTasks: visibleForTab)
        cardVC.update(
            allTasks: list,
            advisors: advisorSnapshots,
            footerAdvisor: footer,
            tab: selectedTab,
            alertCount: counts.alerts,
            activeCount: counts.active,
            readyCount: counts.ready
        )
        if cardOpen {
            repositionCardPanel()
        }
    }

    func selectCardTab(_ mode: CardTabMode) {
        selectedTab = mode
        refreshCardContents()
    }

    func toggleCardPanel(userInitiated: Bool) {
        if cardOpen {
            hideCardPanel()
        } else {
            showCardPanel(manual: userInitiated)
        }
    }

    private func installOutsideClickMonitors() {
        removeOutsideClickMonitors()
        let mask: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
        globalOutsideClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: mask) { [weak self] _ in
            guard let self = self, self.cardOpen else { return }
            let pt = NSEvent.mouseLocation
            if !self.cardVC.panel.frame.contains(pt) && !self.petPanel.frame.contains(pt) {
                DispatchQueue.main.async { [weak self] in
                    self?.hideCardPanel()
                }
            }
        }
        localOutsideClickMonitor = NSEvent.addLocalMonitorForEvents(matching: mask) { [weak self] event in
            if let self = self, self.cardOpen {
                let pt = NSEvent.mouseLocation
                if !self.cardVC.panel.frame.contains(pt) && !self.petPanel.frame.contains(pt) {
                    DispatchQueue.main.async { [weak self] in
                        self?.hideCardPanel()
                    }
                }
            }
            return event
        }
    }

    private func removeOutsideClickMonitors() {
        if let m = globalOutsideClickMonitor {
            NSEvent.removeMonitor(m)
            globalOutsideClickMonitor = nil
        }
        if let m = localOutsideClickMonitor {
            NSEvent.removeMonitor(m)
            localOutsideClickMonitor = nil
        }
    }

    func showCardPanel(manual: Bool) {
        cardOpen = true
        if manual { cardManuallyOpened = true }
        cardVC.setVisualEffectActive(true)
        refreshCardContents(force: true)
        repositionCardPanel()
        if config.visible && !hiddenByFullscreen {
            cardVC.panel.orderFrontRegardless()
            installOutsideClickMonitors()
        }
        warmAntigravityAXIfNeeded()
    }

    func hideCardPanel() {
        removeOutsideClickMonitors()
        cardOpen = false
        cardManuallyOpened = false
        cardVC.panel.orderOut(nil)
        cardVC.setVisualEffectActive(false)
    }

    func repositionCardPanel() {
        let pf = petPanel.frame
        let cf = cardVC.panel.frame
        let petMid = NSPoint(x: pf.midX, y: pf.midY)
        let screen = NSScreen.screens.first(where: { $0.frame.contains(petMid) }) ?? NSScreen.main
        let vis = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        var x = pf.midX - cf.width / 2
        x = max(vis.minX + 10, min(vis.maxX - cf.width - 10, x))

        let aboveY = pf.maxY + 8
        let belowY = pf.minY - cf.height - 8
        let y: CGFloat
        if aboveY + cf.height <= vis.maxY - 6 {
            y = aboveY
        } else if belowY >= vis.minY + 6 {
            y = belowY
        } else {
            y = max(vis.minY + 10, min(vis.maxY - cf.height - 10, aboveY))
        }
        cardVC.panel.setFrameOrigin(NSPoint(x: floor(x), y: floor(y)))
    }

    private func findAntigravityApp() -> NSRunningApplication? {
        let apps = NSWorkspace.shared.runningApplications
        if let exact = apps.first(where: { $0.bundleIdentifier == "com.google.antigravity" && $0.activationPolicy == .regular }) {
            return exact
        }
        if let exactAny = apps.first(where: { $0.bundleIdentifier == "com.google.antigravity" }) {
            return exactAny
        }
        return apps.first(where: { $0.activationPolicy == .regular && ($0.localizedName?.localizedCaseInsensitiveContains("Antigravity") ?? false) })
    }

    private func enableElectronAX(_ appElem: AXUIElement) -> (manual: AXError, enhanced: AXError) {
        let manual = AXUIElementSetAttributeValue(appElem, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        let enhanced = AXUIElementSetAttributeValue(appElem, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        return (manual, enhanced)
    }

    private func warmAntigravityAXIfNeeded() {
        guard config.autoSwitchConversation, AXIsProcessTrusted() else { return }
        guard let app = findAntigravityApp() else { return }
        let pid = app.processIdentifier
        if pid == axWarmedPid { return }
        axWarmedPid = pid
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let appElem = AXUIElementCreateApplication(pid)
            _ = self?.enableElectronAX(appElem)
        }
    }

    func openConversation(_ cid: String) {
        // Refresh fresh live title / BTW routing right before jumping (e.g. if renamed 2s ago)
        if var existing = tasks[cid] {
            let snap = LocalTruthScanner.scanSnapshot()
            let isMainInTruth = (snap.mainAnns[cid] != nil) || (snap.dbRows[cid]?.parentId.isEmpty == true)
            if isMainInTruth {
                existing.isBtw = false
                existing.parentId = ""
                existing.parentTitle = ""
                let freshTitle = !(snap.mainAnns[cid]?.title ?? "").isEmpty
                    ? snap.mainAnns[cid]!.title
                    : (snap.dbRows[cid]?.title ?? "")
                if !freshTitle.isEmpty {
                    existing.title = freshTitle
                    existing.titleIsReal = true
                }
            } else if let btw = snap.btwAnns[cid] {
                existing.isBtw = true
                existing.parentId = btw.parentId
                existing.parentTitle = btw.parentTitle
                if !btw.title.isEmpty {
                    existing.title = btw.title
                    existing.titleIsReal = true
                }
            }
            if !existing.isBtwThread && (existing.state == .running || existing.state == .background),
               let row = snap.dbRows[cid],
               row.status == "CASCADE_RUN_STATUS_IDLE" && !row.notFullyIdle,
               Date().timeIntervalSince(existing.updatedAt) >= 2.0 {
                existing.state = .ready
            }
            tasks[cid] = existing
        }

        var clickedTask = tasks[cid]
        if clickedTask == nil {
            let snap = LocalTruthScanner.scanSnapshot()
            // Walk parent chain if cid happens to be an internal subagent so clicking jumps to parent conversation.
            var targetCid = cid
            if snap.mainAnns[targetCid] == nil && snap.btwAnns[targetCid] == nil {
                var hops = 0
                while hops < 6, let p = snap.dbRows[targetCid]?.parentId, !p.isEmpty {
                    targetCid = p
                    hops += 1
                    if snap.mainAnns[targetCid] != nil || snap.btwAnns[targetCid] != nil { break }
                }
            }
            let meta = recentMeta[targetCid]
            let isMain = (snap.mainAnns[targetCid] != nil) || (snap.dbRows[targetCid]?.parentId.isEmpty == true) || !(meta?.isBtw ?? false)
            let btw = snap.btwAnns[targetCid]
            let resolvedTitle: String
            let resolvedProject: String
            let isBtwFlag: Bool
            let pId: String
            let pTitle: String
            if let b = btw {
                resolvedTitle = !b.title.isEmpty ? b.title : (meta?.title ?? "")
                resolvedProject = snap.dbRows[b.parentId]?.project ?? (meta?.project ?? "")
                isBtwFlag = true
                pId = b.parentId
                pTitle = b.parentTitle
            } else {
                let real = !(snap.mainAnns[targetCid]?.title ?? "").isEmpty ? snap.mainAnns[targetCid]!.title : (snap.dbRows[targetCid]?.title ?? "")
                resolvedTitle = !real.isEmpty ? real : (meta?.title ?? "")
                resolvedProject = snap.dbRows[targetCid]?.project ?? (meta?.project ?? "")
                isBtwFlag = !isMain
                pId = meta?.parentId ?? ""
                pTitle = meta?.parentTitle ?? ""
            }
            if !resolvedTitle.isEmpty || !resolvedProject.isEmpty {
                clickedTask = TaskRecord(
                    conversationId: targetCid,
                    project: resolvedProject,
                    title: resolvedTitle,
                    titleIsReal: true,
                    state: .idle,
                    detail: "",
                    isSubagent: false,
                    isBtw: isBtwFlag,
                    parentId: pId,
                    parentTitle: pTitle,
                    updatedAt: Date(),
                    unreadAlert: false
                )
            }
        }

        // Only clear finished (.ready) items on click!
        // Blocking alerts (.needs_input / .error) stay visible until actually resolved or explicitly dismissed via 'x'.
        // Running / background tasks always stay visible and still jump cleanly to their conversation.
        if let t = clickedTask, t.state == .ready {
            let nowTs = Date().timeIntervalSince1970
            tasks.removeValue(forKey: cid)
            dismissedAt[cid] = nowTs
            if let adv = advisorSnapshots[cid], adv.severity != "warn" && adv.severity != "crit" {
                dismissedAt["advisor:\(cid)"] = nowTs
            }
            saveDismissedMap(dismissedAt)
            saveTasks(tasks)
            refreshCardContents()
            syncPetVisuals()
            syncAdaptiveTimers()
        }

        // Always collapse the floating card immediately once the user clicks a conversation row.
        hideCardPanel()

        // Activate Antigravity desktop app first.
        let targetApp = findAntigravityApp()
        if let app = targetApp {
            app.activate(options: [.activateAllWindows])
        } else if let url = URL(string: "antigravity://conversation/\(cid)") {
            NSWorkspace.shared.open(url)
        }

        if config.autoSwitchConversation, let task = clickedTask {
            switchGeneration += 1
            let gen = switchGeneration
            smartSwitchTask(pid: targetApp?.processIdentifier, task: task, generation: gen)
        }
    }

    private func cleanQueryString(_ rawInput: String) -> String {
        var raw = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return "" }
        while raw.hasSuffix("…") || raw.hasSuffix(".") {
            raw.removeLast()
        }
        raw = raw.replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.count > 56 {
            raw = String(raw.prefix(56)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return raw
    }

    private func cleanSearchQuery(for task: TaskRecord) -> String {
        return cleanQueryString(task.title)
    }

    private func sendKeyCombo(keyCode: CGKeyCode, flags: CGEventFlags) {
        let src = CGEventSource(stateID: .hidSystemState)
        if let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true),
           let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) {
            down.flags = flags
            up.flags = flags
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
    }

    private func requestAccessibilityPermission(openSettings: Bool) {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
        if openSettings, let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: AX Helpers (Zero-Flash Sidebar Direct Switch + Stuck-Dialog Guard)

    private func axString(_ elem: AXUIElement, _ attr: String) -> String {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, attr as CFString, &ref) == .success,
              let s = ref as? String else { return "" }
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func axBool(_ elem: AXUIElement, _ attr: String) -> Bool {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, attr as CFString, &ref) == .success,
              let num = ref as? NSNumber else { return false }
        return num.boolValue
    }

    private func axFrame(_ elem: AXUIElement) -> CGRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(elem, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let pVal = posRef, let sVal = sizeRef,
              CFGetTypeID(pVal) == AXValueGetTypeID(),
              CFGetTypeID(sVal) == AXValueGetTypeID() else { return nil }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(pVal as! AXValue, .cgPoint, &pt),
              AXValueGetValue(sVal as! AXValue, .cgSize, &sz) else { return nil }
        return CGRect(origin: pt, size: sz)
    }

    private func axActions(_ elem: AXUIElement) -> [String] {
        var ref: CFArray?
        guard AXUIElementCopyActionNames(elem, &ref) == .success,
              let actions = ref as? [String] else { return [] }
        return actions
    }

    private func axSupportsPress(_ elem: AXUIElement) -> Bool {
        return axActions(elem).contains(kAXPressAction as String)
    }

    private func axIsSelectedOrHasSelectedAncestor(_ elem: AXUIElement) -> Bool {
        var cur: AXUIElement? = elem
        for _ in 0..<5 {
            guard let node = cur else { break }
            if axBool(node, kAXSelectedAttribute as String) { return true }
            var parentRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(node, kAXParentAttribute as CFString, &parentRef) == .success,
                  let p = parentRef, CFGetTypeID(p) == AXUIElementGetTypeID() else { break }
            cur = (p as! AXUIElement)
        }
        return false
    }

    private func axFindClickable(_ elem: AXUIElement) -> AXUIElement? {
        var cur: AXUIElement? = elem
        for _ in 0..<7 {
            guard let node = cur else { break }
            if axSupportsPress(node) {
                let role = axString(node, kAXRoleAttribute as String)
                if role != "AXWindow" && role != "AXApplication" && role != "AXWebArea" {
                    return node
                }
            }
            var parentRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(node, kAXParentAttribute as CFString, &parentRef) == .success,
                  let p = parentRef, CFGetTypeID(p) == AXUIElementGetTypeID() else { break }
            cur = (p as! AXUIElement)
        }
        return nil
    }

    private func findPrimaryAntigravityWindow(_ appElem: AXUIElement) -> AXUIElement? {
        var winRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appElem, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
           let wObj = winRef, CFGetTypeID(wObj) == AXUIElementGetTypeID() {
            let win = (wObj as! AXUIElement)
            if let fr = axFrame(win), fr.height >= 200, fr.width >= 300 {
                return win
            }
        }
        winRef = nil
        if AXUIElementCopyAttributeValue(appElem, kAXMainWindowAttribute as CFString, &winRef) == .success,
           let wObj = winRef, CFGetTypeID(wObj) == AXUIElementGetTypeID() {
            let win = (wObj as! AXUIElement)
            if let fr = axFrame(win), fr.height >= 200, fr.width >= 300 {
                return win
            }
        }
        var listRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &listRef) == .success,
           let wins = listRef as? [AXUIElement], !wins.isEmpty {
            var best: AXUIElement? = nil
            var bestArea: CGFloat = -1
            for w in wins {
                let area = axFrame(w).map { $0.width * $0.height } ?? 0
                if area > bestArea {
                    bestArea = area
                    best = w
                }
            }
            if let b = best { return b }
        }
        return nil
    }

    private func syntheticClickAt(point: CGPoint) {
        let savedLoc = CGEvent(source: nil)?.location
        let src = CGEventSource(stateID: .hidSystemState)
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left),
           let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
           let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) {
            move.post(tap: .cghidEventTap)
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
        if let restore = savedLoc {
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.04) {
                let s = CGEventSource(stateID: .hidSystemState)
                CGEvent(mouseEventSource: s, mouseType: .mouseMoved, mouseCursorPosition: restore, mouseButton: .left)?.post(tap: .cghidEventTap)
            }
        }
    }

    private func textMatchesQuery(_ candidate: String, queryLower: String) -> Bool {
        var c = candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var q = queryLower.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if c.isEmpty || q.isEmpty { return false }
        let genericTitles: Set<String> = ["antigravity", "settings", "preferences", "welcome"]
        if genericTitles.contains(c) { return false }

        let candidateTruncated = c.hasSuffix("...") || c.hasSuffix("…")
        while c.hasSuffix(".") || c.hasSuffix("…") {
            c.removeLast()
        }
        c = c.trimmingCharacters(in: .whitespacesAndNewlines)
        while q.hasSuffix(".") || q.hasSuffix("…") {
            q.removeLast()
        }
        q = q.trimmingCharacters(in: .whitespacesAndNewlines)
        if c.isEmpty || q.isEmpty { return false }

        if c == q { return true }
        if q.count >= 4 && c.contains(q) { return true }
        if candidateTruncated && c.count >= 6 && q.hasPrefix(c) { return true }
        if c.count >= 12 && q.hasPrefix(c) { return true }
        return false
    }

    private enum AXSwitchAttempt {
        case alreadyActive
        case clickedSidebar
        case notFound
    }

    private func axNodeText(_ node: AXUIElement) -> String {
        let title = axString(node, kAXTitleAttribute as String)
        if !title.isEmpty { return title }
        let desc = axString(node, kAXDescriptionAttribute as String)
        if !desc.isEmpty { return desc }
        let val = axString(node, kAXValueAttribute as String)
        if !val.isEmpty { return val }
        return axString(node, kAXHelpAttribute as String)
    }

    /// Finds Antigravity's explicit left Sidebar AXGroup (isolating out embedded webviews/panels).
    private func findSidebarContainer(in window: AXUIElement, winFrame: CGRect) -> (elem: AXUIElement?, visited: Int) {
        let sidebarMaxX = winFrame.minX + min(420, winFrame.width * 0.36)
        var queue: [(AXUIElement, Int)] = [(window, 0)]
        var idx = 0
        let maxNodes = 2200
        let maxDepth = 24

        while idx < queue.count && idx < maxNodes {
            let (node, depth) = queue[idx]
            idx += 1

            let role = axString(node, kAXRoleAttribute as String)
            if role == "AXGroup" {
                let title = axString(node, kAXTitleAttribute as String)
                let desc = axString(node, kAXDescriptionAttribute as String)
                if title == "Sidebar" || desc == "Sidebar" {
                    return (node, idx)
                }
            }

            if depth >= 4, let fr = axFrame(node), fr.width > 40, fr.height > 40, fr.minX > sidebarMaxX + 20 {
                continue
            }

            if depth < maxDepth {
                var childRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childRef) == .success,
                   let children = childRef as? [AXUIElement] {
                    for c in children {
                        if queue.count >= maxNodes { break }
                        queue.append((c, depth + 1))
                    }
                }
            }
        }
        return (nil, idx)
    }

    /// Searches strictly inside Antigravity's Sidebar container for a matching conversation AXLink.
    private func findSidebarLink(in sidebar: AXUIElement, queryLower: String) -> (link: AXUIElement?, visited: Int) {
        var queue: [(AXUIElement, Int)] = [(sidebar, 0)]
        var idx = 0
        let maxNodes = 2500
        let maxDepth = 20

        while idx < queue.count && idx < maxNodes {
            let (node, depth) = queue[idx]
            idx += 1

            let role = axString(node, kAXRoleAttribute as String)
            if role == "AXLink" {
                let title = axString(node, kAXTitleAttribute as String)
                let desc = axString(node, kAXDescriptionAttribute as String)
                let val = axString(node, kAXValueAttribute as String)
                if textMatchesQuery(title, queryLower: queryLower)
                    || textMatchesQuery(desc, queryLower: queryLower)
                    || textMatchesQuery(val, queryLower: queryLower) {
                    return (node, idx)
                }
            }

            if depth < maxDepth {
                var childRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childRef) == .success,
                   let children = childRef as? [AXUIElement] {
                    for c in children {
                        if queue.count >= maxNodes { break }
                        queue.append((c, depth + 1))
                    }
                }
            }
        }
        return (nil, idx)
    }

    /// Searches Antigravity's top tab/header bar (y <= winFrame.minY + 105) for a matching AXButton,
    /// strictly excluding any "Close ..." dismiss buttons.
    private func findTopBarButton(in window: AXUIElement, winFrame: CGRect, matching queryLower: String, requirePrefix: String? = nil, minWidth: CGFloat = 36) -> AXUIElement? {
        let headerMaxY = winFrame.minY + 108
        var queue: [(AXUIElement, Int)] = [(window, 0)]
        var idx = 0
        let maxNodes = 3200
        let maxDepth = 32

        while idx < queue.count && idx < maxNodes {
            let (node, depth) = queue[idx]
            idx += 1

            let nodeFrame = axFrame(node)
            if depth >= 4, let fr = nodeFrame, fr.width > 40, fr.height > 40, fr.minY > headerMaxY + 24 {
                continue
            }

            let role = axString(node, kAXRoleAttribute as String)
            if role == "AXButton", let fr = nodeFrame, fr.minY <= headerMaxY, fr.height >= 16, fr.height <= 64, fr.width >= minWidth {
                let title = axString(node, kAXTitleAttribute as String)
                let desc = axString(node, kAXDescriptionAttribute as String)
                let label = !title.isEmpty ? title : desc
                let lowerLabel = label.lowercased()
                if !label.isEmpty && !lowerLabel.hasPrefix("close ") && !lowerLabel.hasPrefix("toggle ") {
                    if let req = requirePrefix {
                        if lowerLabel.hasPrefix(req.lowercased()) {
                            let rest = String(label.dropFirst(req.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                            if textMatchesQuery(rest, queryLower: queryLower) {
                                return node
                            }
                        }
                    } else if textMatchesQuery(label, queryLower: queryLower) {
                        return node
                    }
                }
            }

            if depth < maxDepth {
                var childRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childRef) == .success,
                   let children = childRef as? [AXUIElement] {
                    for c in children {
                        if queue.count >= maxNodes { break }
                        queue.append((c, depth + 1))
                    }
                }
            }
        }
        return nil
    }

    private func axExpanded(_ elem: AXUIElement) -> Bool? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, kAXExpandedAttribute as CFString, &ref) == .success,
              let num = ref as? NSNumber else { return nil }
        return num.boolValue
    }

    /// Finds a collapsible section header AXButton inside Sidebar (e.g. "Conversations", "Projects", or a workspace project name).
    private func findSidebarSectionButton(in sidebar: AXUIElement, sectionName: String) -> AXUIElement? {
        let targetLower = sectionName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if targetLower.isEmpty { return nil }
        var queue: [(AXUIElement, Int)] = [(sidebar, 0)]
        var idx = 0
        let maxNodes = 2500
        let maxDepth = 18

        while idx < queue.count && idx < maxNodes {
            let (node, depth) = queue[idx]
            idx += 1

            let role = axString(node, kAXRoleAttribute as String)
            if role == "AXButton" {
                let title = axString(node, kAXTitleAttribute as String).lowercased()
                let desc = axString(node, kAXDescriptionAttribute as String).lowercased()
                if title == targetLower || desc == targetLower {
                    return node
                }
            }

            if depth < maxDepth {
                var childRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childRef) == .success,
                   let children = childRef as? [AXUIElement] {
                    for c in children {
                        if queue.count >= maxNodes { break }
                        queue.append((c, depth + 1))
                    }
                }
            }
        }
        return nil
    }

    private func pressAXElement(_ elem: AXUIElement) -> Bool {
        let preFrame = axFrame(elem)
        let wasOffscreen = (preFrame == nil) || (preFrame!.height <= 4) || (preFrame!.width <= 4)
        if axActions(elem).contains("AXScrollToVisible") {
            _ = AXUIElementPerformAction(elem, "AXScrollToVisible" as CFString)
            if wasOffscreen {
                // Give Electron's scroll viewport a brief beat to bring 1px offscreen rows into layout before pressing.
                Thread.sleep(forTimeInterval: 0.06)
            }
        }
        return AXUIElementPerformAction(elem, kAXPressAction as CFString) == .success
    }

    /// Zero-flash Main conversation switch: strictly scoped to Antigravity's Sidebar AXGroup
    /// (zero risk of clicking embedded browser / plugin side-panel controls).
    /// Handles scrolled-out 1px rows (e.g. bottom Conversations section) and auto-expands collapsed
    /// project / Conversations sections strictly when kAXExpandedAttribute == false.
    private func tryZeroFlashMainSwitch(pid: pid_t, query: String, project: String = "") -> (attempt: AXSwitchAttempt, visitedNodes: Int) {
        let appElem = AXUIElementCreateApplication(pid)
        _ = enableElectronAX(appElem)

        guard let window = findPrimaryAntigravityWindow(appElem) else {
            return (.notFound, 0)
        }
        let queryLower = query.lowercased()
        let winFrame = axFrame(window) ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        let winTitle = axString(window, kAXTitleAttribute as String)

        // 1) Try pressing the exact AXLink inside Antigravity's Sidebar first.
        //    Works cleanly for Projects, Pinned Conversations, and outside-of-project Conversations.
        let sbSearch = findSidebarContainer(in: window, winFrame: winFrame)
        var totalVisited = sbSearch.visited
        if let sidebar = sbSearch.elem {
            var linkRes = findSidebarLink(in: sidebar, queryLower: queryLower)
            totalVisited += linkRes.visited

            // 1b) If not found, auto-expand collapsed parent section ONLY when AXExpanded == false
            if linkRes.link == nil {
                var didExpand = false
                if !project.isEmpty {
                    if let projRoot = findSidebarSectionButton(in: sidebar, sectionName: "Projects"),
                       axExpanded(projRoot) == false,
                       pressAXElement(projRoot) {
                        didExpand = true
                        Thread.sleep(forTimeInterval: 0.14)
                    }
                    if let projBtn = findSidebarSectionButton(in: sidebar, sectionName: project),
                       axExpanded(projBtn) == false,
                       pressAXElement(projBtn) {
                        didExpand = true
                        Thread.sleep(forTimeInterval: 0.16)
                    }
                } else {
                    if let convBtn = findSidebarSectionButton(in: sidebar, sectionName: "Conversations"),
                       axExpanded(convBtn) == false,
                       pressAXElement(convBtn) {
                        didExpand = true
                        Thread.sleep(forTimeInterval: 0.16)
                    }
                }
                if didExpand {
                    let retryRes = findSidebarLink(in: sidebar, queryLower: queryLower)
                    totalVisited += retryRes.visited
                    linkRes = retryRes
                }
            }

            if let link = linkRes.link, pressAXElement(link) {
                // Also focus the main "Conversation: <title>" tab button if we were viewing a BTW drawer
                if let mainBtn = findTopBarButton(in: window, winFrame: winFrame, matching: queryLower, requirePrefix: "Conversation:") {
                    _ = pressAXElement(mainBtn)
                }
                return (.clickedSidebar, totalVisited)
            }
        }

        // 2) If not currently mounted in Sidebar (e.g. older item outside default list), check if already active!
        if textMatchesQuery(winTitle, queryLower: queryLower) {
            if let mainBtn = findTopBarButton(in: window, winFrame: winFrame, matching: queryLower, requirePrefix: "Conversation:") {
                _ = pressAXElement(mainBtn)
            }
            return (.alreadyActive, max(totalVisited, 1))
        }

        return (.notFound, totalVisited)
    }

    private func tryOpenSearchConversationsButton(pid: pid_t) -> Bool {
        let appElem = AXUIElementCreateApplication(pid)
        _ = enableElectronAX(appElem)
        guard let window = findPrimaryAntigravityWindow(appElem) else { return false }
        let winFrame = axFrame(window) ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        guard let btn = findTopBarButton(in: window, winFrame: winFrame, matching: "search conversations", requirePrefix: nil, minWidth: 26) else {
            return false
        }
        return pressAXElement(btn)
    }

    private func tryPressBtwTab(pid: pid_t, btwQuery: String) -> Bool {
        let appElem = AXUIElementCreateApplication(pid)
        _ = enableElectronAX(appElem)
        guard let window = findPrimaryAntigravityWindow(appElem) else { return false }
        let winFrame = axFrame(window) ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        guard let btn = findTopBarButton(in: window, winFrame: winFrame, matching: btwQuery.lowercased(), requirePrefix: nil) else {
            return false
        }
        return pressAXElement(btn)
    }

    private func probeAntigravityAX(pid: pid_t?, query: String) -> [String: Any] {
        let trusted = AXIsProcessTrusted()
        guard trusted, let targetPid = pid else {
            return ["ok": true, "trusted": trusted, "pid": pid as Any]
        }

        let startTime = Date()
        let appElem = AXUIElementCreateApplication(targetPid)
        let axEnable = enableElectronAX(appElem)

        func runScan() -> (winTitle: String, winFrame: CGRect?, visited: Int, pruned: Int, maxDepthSeen: Int, headerSamples: [[String: Any]], sidebarSamples: [[String: Any]], matches: [[String: Any]]) {
            guard let window = findPrimaryAntigravityWindow(appElem) else {
                return ("", nil, 0, 0, 0, [], [], [])
            }
            let winTitle = axString(window, kAXTitleAttribute as String)
            let winFrame = axFrame(window) ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
            let sidebarMaxX = winFrame.minX + min(460, winFrame.width * 0.40)
            let headerMaxY = winFrame.minY + 135
            let queryLower = query.lowercased()

            var queue: [(AXUIElement, Int)] = [(window, 0)]
            var idx = 0
            var pruned = 0
            var maxDepthSeen = 0
            var headerSamples: [[String: Any]] = []
            var sidebarSamples: [[String: Any]] = []
            var matches: [[String: Any]] = []
            let maxNodes = 6000
            let maxDepth = 36

            while idx < queue.count && idx < maxNodes {
                let (node, depth) = queue[idx]
                idx += 1
                if depth > maxDepthSeen { maxDepthSeen = depth }

                let nodeFrame = axFrame(node)
                if depth >= 4, let fr = nodeFrame, fr.width > 40, fr.height > 40,
                   fr.minX > sidebarMaxX + 20, fr.minY > headerMaxY + 20 {
                    pruned += 1
                    continue
                }

                let role = axString(node, kAXRoleAttribute as String)
                let title = axString(node, kAXTitleAttribute as String)
                let value = axString(node, kAXValueAttribute as String)
                let desc = axString(node, kAXDescriptionAttribute as String)
                let help = axString(node, kAXHelpAttribute as String)
                let text = !title.isEmpty ? title : (!value.isEmpty ? value : (!desc.isEmpty ? desc : help))

                if !text.isEmpty, let fr = nodeFrame, fr.width > 8, fr.height >= 1 {
                    let clipText = text.count > 72 ? String(text.prefix(72)) + "…" : text
                    let entry: [String: Any] = [
                        "role": role,
                        "text": clipText,
                        "depth": depth,
                        "x": Int(fr.minX), "y": Int(fr.minY),
                        "w": Int(fr.width), "h": Int(fr.height),
                        "selected": axIsSelectedOrHasSelectedAncestor(node),
                        "actions": axActions(node)
                    ]
                    if fr.height > 6 && fr.minY <= headerMaxY && fr.height <= 80 && headerSamples.count < 25 {
                        headerSamples.append(entry)
                    } else if fr.height > 6 && fr.minX < sidebarMaxX && fr.width < 460 && fr.height < 110 && sidebarSamples.count < 40 {
                        sidebarSamples.append(entry)
                    }
                    if !queryLower.isEmpty && (
                        textMatchesQuery(title, queryLower: queryLower) ||
                        textMatchesQuery(value, queryLower: queryLower) ||
                        textMatchesQuery(desc, queryLower: queryLower) ||
                        textMatchesQuery(help, queryLower: queryLower)
                    ) && matches.count < 15 {
                        matches.append(entry)
                    }
                }

                if depth < maxDepth {
                    var childRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childRef) == .success,
                       let children = childRef as? [AXUIElement] {
                        for c in children {
                            if queue.count >= maxNodes { break }
                            queue.append((c, depth + 1))
                        }
                    }
                }
            }
            return (winTitle, winFrame, idx, pruned, maxDepthSeen, headerSamples, sidebarSamples, matches)
        }

        var res = runScan()
        var retriedAfterWarmup = false
        if res.visited <= 12 {
            retriedAfterWarmup = true
            Thread.sleep(forTimeInterval: 0.25)
            res = runScan()
        }

        let elapsedMs = Int(Date().timeIntervalSince(startTime) * 1000)
        var frameObj: [String: Int] = [:]
        if let f = res.winFrame {
            frameObj = ["x": Int(f.minX), "y": Int(f.minY), "w": Int(f.width), "h": Int(f.height)]
        }
        return [
            "ok": true,
            "trusted": trusted,
            "pid": targetPid,
            "manualAXError": axEnable.manual.rawValue,
            "enhancedUIError": axEnable.enhanced.rawValue,
            "retriedAfterWarmup": retriedAfterWarmup,
            "elapsedMs": elapsedMs,
            "windowTitle": res.winTitle,
            "windowFrame": frameObj,
            "visitedNodes": res.visited,
            "prunedSubtrees": res.pruned,
            "maxDepthSeen": res.maxDepthSeen,
            "headerSamples": res.headerSamples,
            "sidebarSamples": res.sidebarSamples,
            "matches": res.matches
        ]
    }

    private func isSearchBoxStillStuck(pid: pid_t, queryLower: String) -> Bool {
        let appElem = AXUIElementCreateApplication(pid)
        var focusRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElem, kAXFocusedUIElementAttribute as CFString, &focusRef) == .success,
              let fObj = focusRef, CFGetTypeID(fObj) == AXUIElementGetTypeID() else { return false }
        let focused = (fObj as! AXUIElement)
        let role = axString(focused, kAXRoleAttribute as String)
        guard role == "AXTextField" || role == "AXSearchField" || role == "AXComboBox" else { return false }
        let val = axString(focused, kAXValueAttribute as String).lowercased()
        return !val.isEmpty && (val == queryLower || val.contains(queryLower) || queryLower.contains(val))
    }

    private func isSwitchCurrent(_ generation: Int) -> Bool {
        if Thread.isMainThread {
            return switchGeneration == generation
        }
        var ok = false
        DispatchQueue.main.sync {
            ok = (self.switchGeneration == generation)
        }
        return ok
    }

    private func smartSwitchTask(pid: pid_t?, task: TaskRecord, generation: Int) {
        if !AXIsProcessTrusted() {
            if !hasPromptedAccessibility {
                hasPromptedAccessibility = true
                requestAccessibilityPermission(openSettings: false)
            }
            return
        }

        if task.isBtwThread {
            let parentQuery = cleanQueryString(task.parentTitle ?? "")
            let btwQuery = cleanQueryString(task.title)
            if parentQuery.isEmpty && btwQuery.isEmpty { return }

            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.08) { [weak self] in
                guard let self = self, self.isSwitchCurrent(generation) else { return }
                guard let targetPid = pid else { return }

                // Fast path: if already inside parent conversation and BTW tab is right there in top bar, press it directly!
                if !btwQuery.isEmpty && self.tryPressBtwTab(pid: targetPid, btwQuery: btwQuery) {
                    return
                }

                guard !parentQuery.isEmpty else { return }

                // Step 1: Switch to parent Main conversation first
                var res = self.tryZeroFlashMainSwitch(pid: targetPid, query: parentQuery, project: task.project)
                if res.attempt == .notFound && res.visitedNodes <= 12 {
                    Thread.sleep(forTimeInterval: 0.22)
                    guard self.isSwitchCurrent(generation) else { return }
                    res = self.tryZeroFlashMainSwitch(pid: targetPid, query: parentQuery, project: task.project)
                }

                let hopToBtwTab = { [weak self] in
                    guard let self = self, !btwQuery.isEmpty else { return }
                    DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.28) { [weak self] in
                        guard let self = self, self.isSwitchCurrent(generation) else { return }
                        if !self.tryPressBtwTab(pid: targetPid, btwQuery: btwQuery) {
                            Thread.sleep(forTimeInterval: 0.26)
                            guard self.isSwitchCurrent(generation) else { return }
                            _ = self.tryPressBtwTab(pid: targetPid, btwQuery: btwQuery)
                        }
                    }
                }

                if res.attempt == .alreadyActive || res.attempt == .clickedSidebar {
                    hopToBtwTab()
                    return
                }

                // Fallback Step 1 via Cmd+K with parent's real title, then hop to BTW tab
                DispatchQueue.main.async { [weak self] in
                    guard let self = self, self.switchGeneration == generation else { return }
                    self.performCmdKSwitch(pid: targetPid, query: parentQuery, generation: generation, onFinished: hopToBtwTab)
                }
            }
            return
        }

        // Main conversation switch (works identically for running, background, needs_input, error, and ready!)
        let query = cleanSearchQuery(for: task)
        if query.isEmpty { return }

        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.08) { [weak self] in
            guard let self = self, self.isSwitchCurrent(generation) else { return }
            if let targetPid = pid {
                var res = self.tryZeroFlashMainSwitch(pid: targetPid, query: query, project: task.project)
                if res.attempt == .notFound && res.visitedNodes <= 12 {
                    Thread.sleep(forTimeInterval: 0.22)
                    guard self.isSwitchCurrent(generation) else { return }
                    res = self.tryZeroFlashMainSwitch(pid: targetPid, query: query, project: task.project)
                }
                if res.attempt == .alreadyActive || res.attempt == .clickedSidebar {
                    return // Done with zero search-palette flash!
                }
            }
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.switchGeneration == generation else { return }
                self.performCmdKSwitch(pid: pid, query: query, generation: generation, onFinished: nil)
            }
        }
    }

    private func performCmdKSwitch(pid: pid_t?, query: String, generation: Int, onFinished: (() -> Void)?) {
        // Snapshot current pasteboard so user clipboard is restored losslessly.
        let pb = NSPasteboard.general
        var savedItems: [[NSPasteboard.PasteboardType: Data]] = []
        if let items = pb.pasteboardItems {
            for item in items {
                var dict: [NSPasteboard.PasteboardType: Data] = [:]
                for type in item.types {
                    if let data = item.data(forType: type) {
                        dict[type] = data
                    }
                }
                if !dict.isEmpty { savedItems.append(dict) }
            }
        }

        let queryLower = query.lowercased()

        // 1) Prefer clicking Antigravity's dedicated "Search Conversations" toolbar button
        //    (immune to embedded terminal/webview Cmd+K hijacking); fall back to Cmd+K if absent.
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.04) { [weak self] in
            guard let self = self, self.isSwitchCurrent(generation) else { return }
            let openedViaBtn = (pid != nil) ? self.tryOpenSearchConversationsButton(pid: pid!) : false
            if !openedViaBtn {
                DispatchQueue.main.async { [weak self] in
                    guard let self = self, self.switchGeneration == generation else { return }
                    self.sendKeyCombo(keyCode: 40, flags: .maskCommand) // 'k'
                }
            }
        }

        // 2) Paste full conversation title (supports CJK + English cleanly)
        var afterWriteChangeCount = -1
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { [weak self] in
            guard let self = self, self.switchGeneration == generation else { return }
            pb.clearContents()
            pb.setString(query, forType: .string)
            afterWriteChangeCount = pb.changeCount
            self.sendKeyCombo(keyCode: 0, flags: .maskCommand) // Cmd+A clear any existing text
            self.sendKeyCombo(keyCode: 9, flags: .maskCommand) // Cmd+V paste title
        }

        // 3) Press Return to jump to the top matching conversation
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.56) { [weak self] in
            guard let self = self, self.switchGeneration == generation else { return }
            self.sendKeyCombo(keyCode: 36, flags: []) // Return
        }

        // 4) Guard against Search palette staying stuck open (e.g., if already on that conversation or no match)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.80) { [weak self] in
            guard let self = self, self.switchGeneration == generation else { return }
            if let targetPid = pid, self.isSearchBoxStillStuck(pid: targetPid, queryLower: queryLower) {
                self.sendKeyCombo(keyCode: 53, flags: []) // Esc closes stuck search palette only
            }
            onFinished?()
        }

        // 5) Restore original clipboard if untouched by user
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.94) {
            if afterWriteChangeCount >= 0 && pb.changeCount == afterWriteChangeCount {
                pb.clearContents()
                if !savedItems.isEmpty {
                    let restored: [NSPasteboardItem] = savedItems.map { dict in
                        let item = NSPasteboardItem()
                        for (t, d) in dict { item.setData(d, forType: t) }
                        return item
                    }
                    pb.writeObjects(restored)
                }
            }
        }
    }

    func dismissAdvisor(_ cid: String) {
        dismissedAt["advisor:\(cid)"] = Date().timeIntervalSince1970
        saveDismissedMap(dismissedAt)
        refreshCardContents()
    }

    func dismissTask(_ cid: String) {
        guard tasks.removeValue(forKey: cid) != nil else { return }
        dismissedAt[cid] = Date().timeIntervalSince1970
        saveDismissedMap(dismissedAt)
        if activeViewDwellCid == cid {
            activeViewDwellCid = ""
            activeViewDwellTicks = 0
        }
        saveTasks(tasks)
        refreshCardContents()
        syncPetVisuals()
        syncAdaptiveTimers()
        if tasks.isEmpty && !cardManuallyOpened {
            hideCardPanel()
        }
    }

    /// Clears ONLY finished (.ready) reminders, never deleting blocking .needs_input or .error tasks!
    func clearReadyTasks() {
        let now = Date().timeIntervalSince1970
        var removedAny = false
        for (cid, t) in tasks where t.state == .ready {
            tasks.removeValue(forKey: cid)
            dismissedAt[cid] = now
            removedAny = true
        }
        if removedAny {
            saveDismissedMap(dismissedAt)
            activeViewDwellCid = ""
            activeViewDwellTicks = 0
            saveTasks(tasks)
            refreshCardContents()
            syncPetVisuals()
            syncAdaptiveTimers()
        }
        if summaryCounts().alerts == 0 && !cardManuallyOpened {
            hideCardPanel()
        }
    }

    func clearAllTasks() {
        let now = Date().timeIntervalSince1970
        for cid in tasks.keys {
            dismissedAt[cid] = now
        }
        saveDismissedMap(dismissedAt)
        tasks.removeAll()
        activeViewDwellCid = ""
        activeViewDwellTicks = 0
        saveTasks(tasks)
        refreshCardContents()
        syncPetVisuals()
        syncAdaptiveTimers()
        hideCardPanel()
    }

    func savePetPosition(_ origin: NSPoint) {
        config.posX = Double(origin.x)
        config.posY = Double(origin.y)
        saveConfig(config)
    }

    // MARK: Visibility & Global Hotkey (Option + Command + P)

    private func applyVisibility() {
        if config.visible && !hiddenByFullscreen {
            ensurePetWithinVisibleBounds(persist: false)
            applyWindowLevelMode(reassertFront: false)
            if resolvedWindowLevelMode().isAlwaysOnTop {
                petPanel.orderFrontRegardless()
            } else {
                petPanel.orderFront(nil)
            }
            if cardOpen {
                cardVC.setVisualEffectActive(true)
                if cardNeedsRefresh {
                    refreshCardContents(force: true)
                }
                repositionCardPanel()
                cardVC.panel.orderFrontRegardless()
                installOutsideClickMonitors()
            }
        } else {
            removeOutsideClickMonitors()
            petPanel.orderOut(nil)
            cardVC.panel.orderOut(nil)
            cardVC.setVisualEffectActive(false)
        }
        syncPetVisuals()
    }

    func toggleVisibility() {
        config.visible.toggle()
        saveConfig(config)
        applyVisibility()
    }

    private func setupGlobalHotkey() {
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let selfPtr = UnsafeMutableRawPointer(Unmanaged.passUnretained(self).toOpaque())
        InstallEventHandler(GetApplicationEventTarget(), { _, _, userData in
            guard let ptr = userData else { return noErr }
            let ctrl = Unmanaged<DeskPetController>.fromOpaque(ptr).takeUnretainedValue()
            DispatchQueue.main.async { ctrl.toggleVisibility() }
            return noErr
        }, 1, &eventType, selfPtr, nil)

        let hotKeyID = EventHotKeyID(signature: OSType(0x44504554), id: 1) // 'DPET'
        // KeyCode 35 = 'P', cmdKey | optionKey
        RegisterEventHotKey(UInt32(35), UInt32(cmdKey | optionKey), hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef)
    }

    // MARK: Right-Click Context Menu & Skin Import

    func buildContextMenu() -> NSMenu {
        skinLibrary.reload()
        let menu = NSMenu()

        let toggleCardItem = NSMenuItem(title: cardOpen ? "收起并行任务看板" : "展开并行任务看板", action: #selector(menuToggleCard), keyEquivalent: "")
        toggleCardItem.target = self
        menu.addItem(toggleCardItem)

        if summaryCounts().ready > 0 {
            let clearItem = NSMenuItem(title: "清除已完成提醒（保留待确认）", action: #selector(menuClearReady), keyEquivalent: "")
            clearItem.target = self
            menu.addItem(clearItem)
        }
        if !tasks.isEmpty {
            let clearAllItem = NSMenuItem(title: "清空当前任务列表", action: #selector(menuClearAllTasks), keyEquivalent: "")
            clearAllItem.target = self
            menu.addItem(clearAllItem)
        }

        menu.addItem(.separator())

        // Skins submenu
        let skinMenu = NSMenu()
        for s in skinLibrary.skins where s.isBuiltIn {
            let item = NSMenuItem(title: s.displayName, action: #selector(menuSelectSkin(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = s.id
            item.state = (currentSkin.id == s.id) ? .on : .off
            skinMenu.addItem(item)
        }

        let customSkins = skinLibrary.skins.filter { !$0.isBuiltIn }
        if !customSkins.isEmpty {
            skinMenu.addItem(.separator())
            for s in customSkins {
                let item = NSMenuItem(title: s.displayName, action: #selector(menuSelectSkin(_:)), keyEquivalent: "")
                item.target = self
                item.representedObject = s.id
                item.state = (currentSkin.id == s.id) ? .on : .off
                skinMenu.addItem(item)
            }
        }

        skinMenu.addItem(.separator())
        let importItem = NSMenuItem(title: "导入自定义皮肤 (PNG / GIF / 文件夹)…", action: #selector(menuImportSkin), keyEquivalent: "")
        importItem.target = self
        skinMenu.addItem(importItem)

        let openDirItem = NSMenuItem(title: "打开皮肤文件夹", action: #selector(menuOpenSkinsFolder), keyEquivalent: "")
        openDirItem.target = self
        skinMenu.addItem(openDirItem)

        let skinRoot = NSMenuItem(title: "切换宠物皮肤", action: nil, keyEquivalent: "")
        skinRoot.submenu = skinMenu
        menu.addItem(skinRoot)

        // Embedded continuous live scale slider right inside context menu (50% ~ 220%)
        let sliderContainer = NSView(frame: NSRect(x: 0, y: 0, width: 236, height: 34))
        let titleLbl = NSTextField(labelWithString: "大小")
        titleLbl.font = NSFont.systemFont(ofSize: 12.5, weight: .regular)
        titleLbl.frame = NSRect(x: 14, y: 8, width: 32, height: 18)

        let slider = NSSlider(value: config.scale, minValue: 0.50, maxValue: 2.20, target: self, action: #selector(menuScaleSliderChanged(_:)))
        slider.isContinuous = true
        slider.frame = NSRect(x: 50, y: 7, width: 132, height: 20)

        let pctLbl = NSTextField(labelWithString: "\(Int(round(config.scale * 100)))%")
        pctLbl.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        pctLbl.alignment = .right
        pctLbl.frame = NSRect(x: 186, y: 8, width: 38, height: 18)
        scaleValueLabel = pctLbl

        sliderContainer.addSubview(titleLbl)
        sliderContainer.addSubview(slider)
        sliderContainer.addSubview(pctLbl)

        let sliderItem = NSMenuItem()
        sliderItem.view = sliderContainer
        menu.addItem(sliderItem)

        let resetScaleItem = NSMenuItem(title: "恢复默认大小 (100% · 支持 ⌘+滚轮缩放)", action: #selector(menuResetScale), keyEquivalent: "")
        resetScaleItem.target = self
        menu.addItem(resetScaleItem)

        let resetPositionItem = NSMenuItem(title: "复位桌宠位置（回到右下角）", action: #selector(menuResetPosition), keyEquivalent: "")
        resetPositionItem.target = self
        menu.addItem(resetPositionItem)

        menu.addItem(.separator())

        let popUrgentItem = NSMenuItem(title: "待确认/报错时自动弹看板（完成后不弹）", action: #selector(menuToggleAutoPopUrgent), keyEquivalent: "")
        popUrgentItem.target = self
        popUrgentItem.state = config.autoPopOnUrgent ? .on : .off
        menu.addItem(popUrgentItem)

        let bannerItem = NSMenuItem(title: "macOS 右上角静默横幅提醒", action: #selector(menuToggleBanner), keyEquivalent: "")
        bannerItem.target = self
        bannerItem.state = config.notificationsEnabled ? .on : .off
        menu.addItem(bannerItem)

        if AXIsProcessTrusted() {
            let switchItem = NSMenuItem(title: "点击自动切对话标签页 (已就绪)", action: #selector(menuToggleAutoSwitch), keyEquivalent: "")
            switchItem.target = self
            switchItem.state = config.autoSwitchConversation ? .on : .off
            menu.addItem(switchItem)
        } else {
            let authItem = NSMenuItem(title: "开启点击自动切对话（授权辅助功能）…", action: #selector(menuAuthorizeAccessibility), keyEquivalent: "")
            authItem.target = self
            menu.addItem(authItem)
        }

        let currentLevelMode = resolvedWindowLevelMode()
        let levelMenu = NSMenu()
        let levelOptions: [(PetWindowLevelMode, String)] = [
            (.topmost, "始终在最上层（强置顶）"),
            (.floating, "普通浮层（仅压过常规窗口）"),
            (.normal, "不置顶（允许其他应用盖住）")
        ]
        for (mode, label) in levelOptions {
            let item = NSMenuItem(title: label, action: #selector(menuSelectWindowLevel(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = mode.rawValue
            item.state = (currentLevelMode == mode) ? .on : .off
            levelMenu.addItem(item)
        }
        let levelRoot = NSMenuItem(title: "窗口层级", action: nil, keyEquivalent: "")
        levelRoot.submenu = levelMenu
        menu.addItem(levelRoot)

        let fsItem = NSMenuItem(title: "全屏应用时自动隐藏", action: #selector(menuToggleFullscreenHide), keyEquivalent: "")
        fsItem.target = self
        fsItem.state = config.autoHideFullscreen ? .on : .off
        menu.addItem(fsItem)

        menu.addItem(.separator())

        let hideItem = NSMenuItem(title: "隐藏桌宠 (⌥⌘P 唤回)", action: #selector(menuHidePet), keyEquivalent: "")
        hideItem.target = self
        menu.addItem(hideItem)

        let quitItem = NSMenuItem(title: "退出桌宠", action: #selector(menuQuit), keyEquivalent: "")
        quitItem.target = self
        menu.addItem(quitItem)

        return menu
    }

    @objc private func menuToggleCard() { toggleCardPanel(userInitiated: true) }
    @objc private func menuClearReady() { clearReadyTasks() }
    @objc private func menuClearAllTasks() { clearAllTasks() }
    @objc private func menuHidePet() { toggleVisibility() }
    @objc private func menuQuit() { NSApp.terminate(nil) }

    @objc private func menuSelectSkin(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        config.skin = normalizeSkinId(id)
        saveConfig(config)
        syncPetVisuals(force: true)
    }

    func setScale(_ rawVal: Double) {
        let clamped = min(2.20, max(0.50, rawVal))
        let oldFrame = petPanel.frame
        config.scale = clamped
        let newSz = petWindowSize()
        let proposed = NSPoint(x: oldFrame.midX - newSz.width / 2, y: oldFrame.minY)
        let currentScreen = targetScreen(for: oldFrame, preferCursorScreen: false)
        let newOrigin = currentScreen.map { clampedOrigin(proposed, size: newSz, inside: $0.visibleFrame) }
            ?? clampedPetOrigin(proposed, size: newSz, preferCursorScreen: false)
        petPanel.setFrame(NSRect(origin: newOrigin, size: newSz), display: true)
        if config.posX != nil || config.posY != nil {
            savePetPosition(petPanel.frame.origin)
        } else {
            saveConfig(config)
        }
        petView.frame = NSRect(origin: .zero, size: newSz)
        syncPetVisuals(force: true)
        scaleValueLabel?.stringValue = "\(Int(round(clamped * 100)))%"
        if cardOpen { repositionCardPanel() }
    }

    @objc private func menuScaleSliderChanged(_ sender: NSSlider) {
        setScale(sender.doubleValue)
    }

    @objc private func menuResetScale() {
        setScale(1.0)
    }

    @objc private func menuResetPosition() {
        resetPetPosition()
    }

    @objc private func menuToggleAutoPopUrgent() {
        config.autoPopOnUrgent.toggle()
        saveConfig(config)
    }

    @objc private func menuToggleBanner() {
        config.notificationsEnabled.toggle()
        saveConfig(config)
        if config.notificationsEnabled {
            requestNotificationAuthIfNeeded()
        }
    }

    @objc private func menuToggleAutoSwitch() {
        config.autoSwitchConversation.toggle()
        saveConfig(config)
    }

    @objc private func menuAuthorizeAccessibility() {
        requestAccessibilityPermission(openSettings: true)
    }

    @objc private func menuSelectWindowLevel(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String,
              let mode = PetWindowLevelMode(rawValue: raw) else { return }
        setWindowLevelMode(mode)
    }

    @objc private func menuToggleFullscreenHide() {
        config.autoHideFullscreen.toggle()
        saveConfig(config)
        if !config.autoHideFullscreen && hiddenByFullscreen {
            hiddenByFullscreen = false
            applyVisibility()
        }
    }

    @objc private func menuOpenSkinsFolder() {
        NSWorkspace.shared.open(AppPaths.skinsDir)
    }

    @objc private func menuImportSkin() {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.title = "选择自定义宠物皮肤（单张 PNG/GIF 或多状态文件夹）"
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = [.png, .gif, .jpeg, .webP, .folder]

        if panel.runModal() == .OK, let srcURL = panel.url {
            let fm = FileManager.default
            var isDir: ObjCBool = false
            fm.fileExists(atPath: srcURL.path, isDirectory: &isDir)

            let destURL: URL
            let skinId: String
            if isDir.boolValue {
                let name = srcURL.lastPathComponent
                destURL = AppPaths.skinsDir.appendingPathComponent(name, isDirectory: true)
                try? fm.removeItem(at: destURL)
                try? fm.copyItem(at: srcURL, to: destURL)
                skinId = "custom:\(name)"
            } else {
                let ext = srcURL.pathExtension.lowercased()
                let stem = srcURL.deletingPathExtension().lastPathComponent
                destURL = AppPaths.skinsDir.appendingPathComponent("\(stem).\(ext)")
                try? fm.removeItem(at: destURL)
                try? fm.copyItem(at: srcURL, to: destURL)
                skinId = "custom:\(stem)"
            }

            skinLibrary.reload()
            config.skin = skinId
            saveConfig(config)
            syncPetVisuals(force: true)
        }
    }
}

// MARK: - Entry Point

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = DeskPetController()
app.delegate = controller
app.run()
