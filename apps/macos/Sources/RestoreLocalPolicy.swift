import Foundation

/// A snapshot restores research at a point in time. It must neither select a
/// new recipient for this Mac's Keychain credentials nor reset issued requests.
enum RequestBudgetContinuity {
    static let filename = "RequestBudgetContinuity.json"
    struct Issued: Codable, Equatable { let id: String; let startedAt: String }
    struct Record: Codable {
        let contract: String
        let schemaFingerprint: String?
        let requests: [Issued]
        init(requests: [Issued]) {
            contract=ClientProtocols.contract("paperdigest-request-continuity")
            schemaFingerprint=ClientProtocols.schemaFingerprint("paperdigest-request-continuity")
            self.requests=requests
        }
    }
    static func entries(directory: URL) throws -> [Issued] {
        let file = directory.appendingPathComponent(filename)
        guard FileManager.default.fileExists(atPath: file.path) else {
            if (try? file.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true { throw DesktopError.message("请求历史不能是链接") }
            return []
        }
        let checked = try PrivateStoragePaths.checkedFile(relative: filename, directory: directory)
        let record = try JSONDecoder().decode(Record.self, from: PrivateStoragePaths.boundedData(checked, limit: 32 * 1024 * 1024))
        var header:[String:Any] = ["contract":record.contract]
        if let fingerprint=record.schemaFingerprint { header["schemaFingerprint"]=fingerprint }
        guard ClientProtocols.hasValidHeader(header,"paperdigest-request-continuity"), record.requests.count <= 100_000 else { throw DesktopError.message("请求连续性记录无效") }
        _ = try union([record.requests]); return record.requests
    }
    static func fromSessions(_ sessions: [[String: Any]]) throws -> [Issued] {
        try sessions.filter { $0["requestIssued"] as? Bool == true && $0["syncedHistory"] as? Bool != true }.map {
            guard let id = $0["id"] as? String, let started = $0["startedAt"] as? String else { throw DesktopError.message("原已派发请求缺少身份或时间，未清零使用记录") }
            return Issued(id: id, startedAt: started)
        }
    }
    static func union(_ groups: [[Issued]]) throws -> [Issued] {
        var all: [String: Issued] = [:]
        for item in groups.flatMap({ $0 }) {
            guard !item.id.isEmpty, item.id.utf8.count <= 256,
                  validTime(item.startedAt),
                  item.startedAt.utf8.count <= 64 else { throw DesktopError.message("原请求身份或时间无效") }
            if let old = all[item.id], old != item { throw DesktopError.message("同一原请求的派发时间冲突，未覆盖历史") }
            all[item.id] = item
            guard all.count <= 100_000 else { throw DesktopError.message("请求连续性记录超限，原资料已保留") }
        }
        return all.values.sorted { $0.id < $1.id }
    }
    static func validTime(_ value: String) -> Bool {
        guard value.range(of: "\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,9})?Z\\z", options: .regularExpression) != nil else { return false }
        let parts = value.prefix(19).split(whereSeparator: { "-T:".contains($0) }).compactMap { Int($0) }
        guard parts.count == 6, parts[0] > 0, (1...12).contains(parts[1]), (1...31).contains(parts[2]),
              (0...23).contains(parts[3]), (0...59).contains(parts[4]), (0...59).contains(parts[5]) else { return false }
        var calendar = Calendar(identifier: .gregorian); calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let requested = DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: parts[3], minute: parts[4], second: parts[5])
        guard let date = calendar.date(from: requested) else { return false }
        let actual = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
        return actual.year == parts[0] && actual.month == parts[1] && actual.day == parts[2] && actual.hour == parts[3] && actual.minute == parts[4] && actual.second == parts[5]
    }
    static func count(on day: String, directory: URL, sessions: [[String: Any]]) throws -> Int {
        try union([entries(directory: directory), fromSessions(sessions)]).filter { $0.startedAt.hasPrefix(day) }.count
    }
}

@MainActor enum RestoreLocalPolicy {
    static let connectionKeys: Set<String> = ["podcastOffline", "endpoint", "model", "protocol", "httpProxy", "responsesStream", "reasoningEffort", "maxTokens", "timeoutMs", "dailyRequests"]
    /// Runs before the live-root swap. Only the destination Mac's keys survive;
    /// imported archive keys have already been fully verified then skipped by stage.
    private static func preserveLocalIntegrityKeys(stage: URL, current: URL) throws {
        let fm = FileManager.default
        for relative in BackupCodec.localOnlyKeyPaths {
            let source = current.appendingPathComponent(relative)
            guard fm.fileExists(atPath: source.path) || (try? source.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true else { continue }
            let checked = try PrivateStoragePaths.checkedFile(relative: relative, directory: current)
            let destination = stage.appendingPathComponent(relative), parent = destination.deletingLastPathComponent()
            if fm.fileExists(atPath: parent.path) { _ = try PrivateStoragePaths.checkedDirectory(parent) }
            else { try fm.createDirectory(at: parent, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]) }
            guard !fm.fileExists(atPath: destination.path), (try? destination.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) != true else { throw DesktopError.message("恢复暂存区含本机专用密钥冲突，原空间未改变") }
            try fm.copyItem(at: checked, to: destination)
            try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: destination.path)
        }
    }
    static func apply(stage: URL, current: URL) throws {
        let currentFile = try PrivateStoragePaths.checkedFile(relative: "personal.json", directory: current)
        let stagedFile = try PrivateStoragePaths.checkedFile(relative: "personal.json", directory: stage)
        let currentData = try PrivateStoragePaths.boundedData(currentFile, limit: BackupCodec.maxDecodedBytes)
        let original = try PrivateStoragePaths.boundedData(stagedFile, limit: BackupCodec.maxDecodedBytes)
        guard let local = try JSONSerialization.jsonObject(with: currentData) as? [String: Any],
              var restored = try JSONSerialization.jsonObject(with: original) as? [String: Any] else { throw DesktopError.message("恢复资料无法读取，当前空间保留") }
        try DesktopStore.validate(local); try DesktopStore.validate(restored)
        try preserveLocalIntegrityKeys(stage: stage, current: current)
        let localSettings = local["settings"] as! [String: Any]
        var restoredSettings = restored["settings"] as! [String: Any]
        for key in connectionKeys { restoredSettings.removeValue(forKey: key); if let value = localSettings[key] { restoredSettings[key] = value } }
        // Cross-platform compatibility: Android allows font 14...30 whereas macOS validates 16...24.
        // Preserve untouched original bytes in RestorationReceipts while clamping valid Android font sizes cleanly.
        if let rawFont = restoredSettings["font"],
           let fontValue = rawFont as? Int,
           CFGetTypeID(rawFont as CFTypeRef) != CFBooleanGetTypeID(),
           (14...30).contains(fontValue), !(16...24).contains(fontValue) {
            restoredSettings["font"] = min(24, max(16, fontValue))
        }
        restored["settings"] = restoredSettings
        let requests = try RequestBudgetContinuity.union([
            RequestBudgetContinuity.entries(directory: current), RequestBudgetContinuity.entries(directory: stage),
            RequestBudgetContinuity.fromSessions(local["sessions"] as! [[String: Any]]),
            RequestBudgetContinuity.fromSessions(restored["sessions"] as! [[String: Any]])
        ])
        // Keep the exact original personal bytes alongside the derived effective
        // settings. No source, response, input, note or usage entry is rewritten.
        let receipts = stage.appendingPathComponent("RestorationReceipts", isDirectory: true)
        if FileManager.default.fileExists(atPath: receipts.path) { _ = try PrivateStoragePaths.checkedDirectory(receipts) }
        else { try FileManager.default.createDirectory(at: receipts, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]) }
        let receipt = receipts.appendingPathComponent(UUID().uuidString + "-original-personal.json")
        try original.write(to: receipt, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: receipt.path)
        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
        let continuity = try encoder.encode(RequestBudgetContinuity.Record(requests: requests))
        try continuity.write(to: stage.appendingPathComponent(RequestBudgetContinuity.filename), options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: stage.appendingPathComponent(RequestBudgetContinuity.filename).path)
        try JSONSerialization.data(withJSONObject: restored, options: .sortedKeys).write(to: stagedFile, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: stagedFile.path)
    }
}

// Validate the original format header before decoding its body.
extension RequestBudgetContinuity.Record {
    init(from decoder: Decoder) throws {
        let header=try ClientProtocols.decodeHeader(decoder,"paperdigest-request-continuity")
        let values=try decoder.container(keyedBy:CodingKeys.self)
        contract=header.raw;schemaFingerprint=header.fingerprint
        requests=try values.decode([RequestBudgetContinuity.Issued].self,forKey:.requests)
    }
}

/// A prepared swap is rolled back until the replacement has been reopened.
/// Only sibling names generated by the existing staging and restore code are accepted.
struct RestoreSwap: Codable, Equatable {
    let liveName, backupName, stageName, previous, replacement: String
    static let blocked = DesktopError.message("恢复目录与记录不一致。已停止写入，请保留所有副本并核对恢复记录。")
    static func marker(_ live: URL) -> URL {
        live.deletingLastPathComponent().appendingPathComponent("." + live.lastPathComponent + ".restore-pending.json")
    }
    static func exists(_ file: URL) throws -> Bool {
        var info = stat()
        if lstat(file.path, &info) == 0 {
            guard info.st_mode & S_IFMT != S_IFLNK else { throw blocked }
            return true
        }
        guard errno == ENOENT else { throw blocked }
        return false
    }
    // A directory rename preserves the inode. Bind the manifest to its original
    // root as well, so two independently created copies cannot be interchanged.
    private static func identity(_ dir: URL) throws -> String {
        let root = try PrivateStoragePaths.checkedDirectory(dir).resolvingSymlinksInPath()
        var info = stat()
        guard lstat(root.path, &info) == 0 else { throw blocked }
        var records = ["root":String(info.st_ino)]
        var enumerationFailed = false
        guard let listing = FileManager.default.enumerator(at:root, includingPropertiesForKeys:[.isRegularFileKey,.isDirectoryKey,.isSymbolicLinkKey],errorHandler:{_,_ in enumerationFailed=true;return false}) else { throw blocked }
        for case let url as URL in listing {
            let flags = try url.resourceValues(forKeys:[.isRegularFileKey,.isDirectoryKey,.isSymbolicLinkKey])
            guard flags.isSymbolicLink != true else { throw blocked }
            if flags.isDirectory == true { continue }
            guard flags.isRegularFile == true else { throw blocked }
            let prefix = root.path + "/"
            let physical = url.resolvingSymlinksInPath().path
            guard physical.hasPrefix(prefix) else { throw blocked }
            let path = String(physical.dropFirst(root.path.count))
            guard records[path] == nil else { throw blocked }
            records[path] = try PrivateStoragePaths.sha256File(url)
        }
        guard !enumerationFailed, records["/personal.json"] != nil else { throw blocked }
        return PrivateStoragePaths.sha256(try JSONSerialization.data(withJSONObject:records,options:.sortedKeys))
    }
    private static func validName(_ name:String, _ prefix:String)->Bool {
        name.hasPrefix(prefix) && UUID(uuidString:String(name.dropFirst(prefix.count)))?.uuidString == String(name.dropFirst(prefix.count))
    }
    static func prepare(live:URL, backup:URL, stage:URL) throws -> Self {
        let file = marker(live)
        guard try !exists(file), try !exists(backup),
              live.deletingLastPathComponent().path == backup.deletingLastPathComponent().path,
              live.deletingLastPathComponent().path == stage.deletingLastPathComponent().path,
              validName(backup.lastPathComponent,"PaperDigest-before-restore-"),
              validName(stage.lastPathComponent,".paperdigest-restore-") else { throw blocked }
        let swap = try Self(liveName:live.lastPathComponent, backupName:backup.lastPathComponent,
                            stageName:stage.lastPathComponent, previous:identity(live), replacement:identity(stage))
        let data = try JSONEncoder().encode(swap)
        try data.write(to:file,options:.atomic)
        try FileManager.default.setAttributes([.posixPermissions:0o600],ofItemAtPath:file.path)
        let handle = try FileHandle(forWritingTo:file)
        defer { try? handle.close() }
        try handle.synchronize()
        guard try Data(contentsOf:file) == data else { throw blocked }
        return swap
    }
    func commit(live:URL) throws {
        let old = live.deletingLastPathComponent().appendingPathComponent(backupName)
        guard try Self.identity(live) == replacement, try Self.identity(old) == previous,
              try Self.read(live) == self else { throw Self.blocked }
        try FileManager.default.removeItem(at:Self.marker(live))
    }
    private static func read(_ live:URL) throws -> Self {
        let file = marker(live)
        guard try exists(file), try file.resourceValues(forKeys:[.isRegularFileKey]).isRegularFile == true else { throw blocked }
        return try JSONDecoder().decode(Self.self,from:PrivateStoragePaths.boundedData(file,limit:4096))
    }
    static func recover(_ live:URL) throws {
        let file = marker(live)
        guard try exists(file) else { return }
        let swap = try read(live)
        guard swap.liveName == live.lastPathComponent, validName(swap.backupName,"PaperDigest-before-restore-"),
              validName(swap.stageName,".paperdigest-restore-"), swap.previous != swap.replacement else { throw blocked }
        let parent = live.deletingLastPathComponent()
        let old = parent.appendingPathComponent(swap.backupName), stage = parent.appendingPathComponent(swap.stageName)
        let fm = FileManager.default
        let hasLive = try exists(live), hasStage = try exists(stage), hasOld = try exists(old)
        if hasStage {
            guard try identity(stage) == swap.replacement, hasOld != hasLive,
                  try identity(hasOld ? old : live) == swap.previous else { throw blocked }
        } else {
            guard hasLive, hasOld, try identity(live) == swap.replacement,
                  try identity(old) == swap.previous else { throw blocked }
            try fm.moveItem(at:live,to:stage)
        }
        if hasOld { try fm.moveItem(at:old,to:live) }
        guard try identity(live) == swap.previous else { throw blocked }
        try fm.removeItem(at:file)
    }
}
