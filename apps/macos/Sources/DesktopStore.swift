import Foundation
import Security
import CryptoKit
import Darwin

/// Lives outside the swappable workspace. Never unlink a held lock.
final class WorkspaceLease {
    private let fd: Int32
    init(directory: URL) throws {
        let fm = FileManager.default
        let parent = directory.deletingLastPathComponent().resolvingSymlinksInPath()
        try fm.createDirectory(at: parent, withIntermediateDirectories: true)
        var root = stat()
        if lstat(directory.path, &root) == 0 {
            guard root.st_mode & S_IFMT == S_IFDIR else { throw DesktopError.message("资料库必须是本机普通目录") }
        } else if errno != ENOENT { throw DesktopError.message("无法确认资料库位置") }
        let lock = parent.appendingPathComponent("." + directory.lastPathComponent + ".writer.lock")
        let handle = open(lock.path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0o600)
        var info = stat()
        guard handle >= 0, fstat(handle, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_uid == geteuid(), info.st_nlink == 1, flock(handle, LOCK_EX | LOCK_NB) == 0 else {
            if handle >= 0 { close(handle) }
            throw DesktopError.message("无法独占资料库。请用 ⌘Q 退出其他工作台，再重新打开。")
        }
        fd = handle
    }
    deinit { close(fd) }
}


enum DesktopError: LocalizedError {
    case message(String)
    var errorDescription: String? { switch self { case .message(let text): return text } }
}

// A user dismissed an application-owned operation. Keep its localized message
// while recording cancellation independently of ordinary failure wording.
struct DesktopOperationCancelled:LocalizedError {
    let message:String
    init(_ message:String){self.message=message}
    var errorDescription:String?{message}
}

enum DesktopKeychain {
    static let service = "com.nanless.PaperDigest.models"
    static func load(_ account: String) throws -> String? {
        let query: [String:Any] = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:service,kSecAttrAccount as String:account,kSecReturnData as String:true,kSecMatchLimit as String:kSecMatchLimitOne]
        var value: CFTypeRef?; let status = SecItemCopyMatching(query as CFDictionary,&value)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = value as? Data else { throw DesktopError.message("无法读取钥匙串（\(status)）") }
        return String(data:data,encoding:.utf8)
    }
    static func save(_ text:String, account:String) throws {
        let query:[String:Any] = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:service,kSecAttrAccount as String:account]
        let attributes:[String:Any] = [kSecValueData as String:Data(text.utf8),kSecAttrAccessible as String:kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(query as CFDictionary,attributes as CFDictionary)
        if status == errSecItemNotFound { status = SecItemAdd(query.merging(attributes){_,b in b} as CFDictionary,nil) }
        guard status == errSecSuccess else { throw DesktopError.message("无法保存钥匙串（\(status)）") }
    }
    static func remove(_ account:String) throws {
        let status = SecItemDelete([kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:service,kSecAttrAccount as String:account] as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw DesktopError.message("无法删除钥匙串（\(status)）") }
    }
}

@MainActor final class DesktopStore {
    static let maxNoteBytes = NoteConflictMerger.maxNoteBytes
    static let maxPersonalBytes = NoteConflictMerger.maxPersonalBytes
    let directory:URL
    private(set) var value:[String:Any]
    private var conflictTickets: [String: String] = [:]
    private var pendingNoteConflicts:[String:NoteConflictSnapshot]=[:]
    private let file:URL
    private var diskDigest: SHA256.Digest?
    private func readPersonalFile() throws -> Data? {
        var info = stat()
        guard lstat(file.path, &info) == 0 else {
            if errno == ENOENT { return nil }
            throw DesktopError.message("无法核对个人资料，请先另存草稿。")
        }
        guard info.st_mode & S_IFMT == S_IFREG, info.st_size <= Self.maxPersonalBytes else {
            throw DesktopError.message("个人资料不是普通文件或超过 32 MiB，原文件已保留")
        }
        let data = try Data(contentsOf: file)
        guard data.count <= Self.maxPersonalBytes else { throw DesktopError.message("个人资料过大") }
        return data
    }
    init(directory:URL) throws {
        self.directory=directory; file=directory.appendingPathComponent("personal.json")
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        value = [:]
        if let data = try readPersonalFile() {
            diskDigest = SHA256.hash(data: data)
            guard let object=try JSONSerialization.jsonObject(with:data) as? [String:Any] else { throw DesktopError.message("个人资料格式损坏，原文件已保留") }
            try Self.validate(object);value=object
        } else { value=try ClientProtocols.record(Self.personalFamily,fields:["notes":[:],"favorites":[],"reading":[],"readingState":[:],"annotations":[:],"sessions":[],"jobs":[],"settings":["appearance":"system","font":18,"syncHours":12]]) }
        var jobs=value["jobs"] as? [[String:Any]] ?? []
        for index in jobs.indices where ["running","queued"].contains(jobs[index]["status"] as? String ?? "") {
            jobs[index]["status"]="interrupted"; jobs[index]["message"]="上次运行中断；先核对已保存结果，付费请求不自动重发"
        }
        value["jobs"]=jobs
        try save()
    }
    nonisolated private static let personalFamily="paperdigest-personal-library"
    nonisolated static func validPersonalHeader(_ object:[String:Any])->Bool {
        if object["schema"] != nil { return ClientProtocols.hasValidHeader(object,personalFamily,field:"schema") }
        return ClientProtocols.hasValidHeader(object,personalFamily)
    }
    static func validate(_ object:[String:Any]) throws {
        guard validPersonalHeader(object),object["notes"] is [String:[String:Any]],object["settings"] is [String:Any],object["favorites"] is [String],object["reading"] is [String],object["readingState"] is [String:[String:Any]],object["annotations"] is [String:[[String:Any]]],object["sessions"] is [[String:Any]],object["jobs"] is [[String:Any]] else{throw DesktopError.message("个人资料版本或结构不符，原文件已保留")}
        if object["schema"] != nil, let metadata=object["favoriteCollections"] as? [String:Any],metadata["version"]==nil {
            throw DesktopError.message("原格式研究目录不能混入新格式收藏分类")
        }
        try FavoriteCollections.validate(object["favoriteCollections"])
        for note in (object["notes"] as? [String:[String:Any]] ?? [:]).values {guard note["text"] is String,let revision=note["revision"] as? Int,revision>=0 else{throw DesktopError.message("笔记结构损坏，原文件已保留")}}
        if let raw=object["personalPapers"] {
            guard let papers=raw as? [String:[String:Any]],papers.count<=100000 else{throw DesktopError.message("个人文献索引损坏，原资料已保留")}
            for(id,paper) in papers{try validatePaper(paper,id:id)}
        }
    }
    static func validatePaper(_ paper:[String:Any],id:String) throws {
        guard !id.isEmpty,id.count<=256,paper["id"] as? String==id,let title=paper["title"] as? String,!title.isEmpty,
              let kind=paper["sourceKind"] as? String,!kind.isEmpty,kind.count<=64 else{throw DesktopError.message("个人文献身份、标题或来源类型损坏")}
        for key in ["titleZh","sourceURL","blogURL","pdfURL","sourceVersion","offlinePackageID"]{if let value=paper[key],!(value is NSNull),!(value is String){throw DesktopError.message("个人文献字段类型损坏："+key)}}
        for key in ["authors","tags"]{if let value=paper[key],!(value is [String]){throw DesktopError.message("个人文献列表字段损坏："+key)}}
        if kind=="local"{guard id.hasPrefix("local:"),let path=paper["localPDFPath"] as? String,path.hasPrefix("/"),let hash=paper["pdfSHA"] as? String,hash.range(of:"^[a-f0-9]{64}$",options:.regularExpression) != nil,id=="local:"+hash else{throw DesktopError.message("个人 PDF 路径或内容身份损坏")}}
    }
    func save() throws {
        let data=try JSONSerialization.data(withJSONObject:value,options:[.sortedKeys])
        guard data.count<=Self.maxPersonalBytes else { throw DesktopError.message("个人资料超过 32 MiB 保存上限，原文件已保留") }
        let current = try readPersonalFile().map { SHA256.hash(data: $0) }
        guard current == diskDigest else {
            throw DesktopError.message("磁盘上的个人资料已变化。已停止保存，请另存草稿后重新打开工作台。")
        }
        if current == SHA256.hash(data: data) {
            try FileManager.default.setAttributes([.posixPermissions:0o600],ofItemAtPath:file.path)
            return
        }
        let temp = directory.appendingPathComponent(".personal-" + UUID().uuidString)
        guard FileManager.default.createFile(atPath: temp.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
            throw DesktopError.message("无法暂存个人资料")
        }
        defer { try? FileManager.default.removeItem(at: temp) }
        guard rename(temp.path, file.path) == 0 else { throw DesktopError.message("无法替换个人资料") }
        diskDigest = SHA256.hash(data: data)
    }
    func snapshot()->[String:Any] { value }
    func browserSnapshot()->[String:Any] {
        var projection=value
        projection["favoriteCollectionsWritable"]=(value["favoriteCollections"] as? [String:Any]).map(FavoriteCollections.knownHeader) ?? true
        return projection
    }
    func setting(_ key:String)->Any? { (value["settings"] as? [String:Any])?[key] }
    func updateSettings(_ changes:[String:Any]) throws {
        let allowed:Set<String>=["appearance","font","reduceMotion","podcastOffline","syncHours","httpProxy","endpoint","model","protocol","responsesStream","reasoningEffort","maxTokens","timeoutMs","dailyRequests","lastSettingPane"]
        var settings=value["settings"] as? [String:Any] ?? [:]
        for (key,item) in changes where allowed.contains(key) { settings[key]=item }
        let old=value; value["settings"]=settings
        do { try save() } catch { value=old; throw error }
    }
    private func persist(_ next:[String:Any]) throws {
        guard !(next as NSDictionary).isEqual(to:value) else{return}
        try FavoriteCollections.validate(next["favoriteCollections"])
        let old=value;value=next
        do{try save()}catch{value=old;throw error}
    }
    func setList(_ key:String, ids:[String],now:Date=Date()) throws {
        guard ["favorites","reading"].contains(key) else{throw DesktopError.message("资料清单无效")}
        guard ids.count<=100000 else{throw DesktopError.message("资料清单无效")}
        let ids=Array(Set(ids)).sorted()
        if key=="favorites"{try persist(FavoriteCollections.membership(value,ids:ids,now:now))}
        else{var next=value;next[key]=ids;try persist(next)}
    }
    func editList(_ payload:[String:Any],now:Date=Date()) throws {
        guard let key=payload["key"] as? String,["favorites","reading"].contains(key),let action=payload["action"] as? String,["add","remove","toggle"].contains(action) else{throw DesktopError.message("资料清单操作无效")}
        let ids=Set(try FavoriteCollections.ids(payload["ids"]))
        var current=Set(value[key] as? [String] ?? [])
        if action=="add"{current.formUnion(ids)}else if action=="remove"{current.subtract(ids)}else{current.formSymmetricDifference(ids)}
        try setList(key,ids:current.sorted(),now:now)
    }
    func editFavorites(_ payload:[String:Any],now:Date=Date())throws{
        try persist(FavoriteCollections.edit(value,payload:payload,now:now))
    }
    func saveNote(id:String,text:String,baseRevision:Int,decision:String="edit") throws -> [String:Any] {
        guard !id.isEmpty,text.utf8.count<=Self.maxNoteBytes else { throw DesktopError.message("笔记过长或文献身份缺失") }
        var notes=value["notes"] as? [String:[String:Any]] ?? [:]
        let previous=notes[id] ?? [:], revision=previous["revision"] as? Int ?? 0
        guard revision==baseRevision else { throw DesktopError.message("笔记已在其他视图更新，当前编辑仍保留；请先载入新版本或导出你的草稿") }
        guard revision < Int(Int32.max)-1 else { throw DesktopError.message("笔记修订已达上限") }
        if let conflict = pendingNoteConflicts[id] {
            guard conflict.localNote.utf8.elementsEqual((previous["text"] as? String ?? "").utf8) else {
                throw DesktopError.message("冲突原稿已变化，请重新同步。")
            }
            try archiveInputs(conflict,revision:revision,decision:decision)
        }
        let note:[String:Any]=["text":text,"revision":revision+1,"updatedAt":ISO8601DateFormatter().string(from:Date())]
        notes[id]=note; let old=value; value["notes"]=notes
        do {
            try save()
            conflictTickets[id]=nil
            pendingNoteConflicts.removeValue(forKey:id)
            return note
        } catch { value=old; throw error }
    }
    func noteConflicts()->[NoteConflictSnapshot] {
        pendingNoteConflicts.values.sorted { $0.paperID < $1.paperID }
    }
    func noteConflict(for paperID:String)->NoteConflictSnapshot? {
        pendingNoteConflicts[paperID]
    }
    func noteConflictDictionary(for conflict:NoteConflictSnapshot)->[String:Any] {
        var result=conflict.dictionary
        let stored=(value["notes"] as? [String:[String:Any]])?[conflict.paperID]
        result["ticket"]=conflictTickets[conflict.paperID]
        result["baseRevision"]=(stored?["revision"] as? Int) ?? 0
        return result
    }
    func noteConflictDictionaries()->[[String:Any]] {
        noteConflicts().map { noteConflictDictionary(for:$0) }
    }
    func recordNoteConflicts(_ conflicts:[NoteConflictSnapshot]) {
        for conflict in conflicts {
            conflictTickets[conflict.paperID]=UUID().uuidString
            pendingNoteConflicts[conflict.paperID]=conflict
        }
    }
    func reconcileSyncedNoteConflicts(_ conflicts:[NoteConflictSnapshot]) {
        var reconciled:[String:NoteConflictSnapshot]=[:]
        for conflict in conflicts {
            reconciled[conflict.paperID]=conflict
        }
        conflictTickets=reconciled.mapValues { _ in UUID().uuidString }
        pendingNoteConflicts=reconciled
    }
    func clearNoteConflict(paperID:String) {
        pendingNoteConflicts.removeValue(forKey:paperID)
    }
    func verifyConflictTicket(id:String,ticket:String?) throws {
        guard let ticket, conflictTickets[id] == ticket, pendingNoteConflicts[id] != nil else {
            throw DesktopError.message("冲突中的版本已经变化，请重新核对后选择。")
        }
    }

    // This sibling is deliberately outside the archive collector and cloud workspace.
    private func historyRoot(_ id:String, create:Bool) throws -> URL? {
        let fm=FileManager.default
        var path=directory.deletingLastPathComponent()
        for part in ["."+directory.lastPathComponent+".note-history", Self.digest(Data(id.utf8))] {
            path.appendPathComponent(part,isDirectory:true)
            var info=stat()
            if lstat(path.path,&info) != 0 {
                guard errno==ENOENT else { throw DesktopError.message("无法核对冲突历史目录") }
                if !create { return nil }
                try fm.createDirectory(at:path,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
            }
            guard lstat(path.path,&info)==0,info.st_mode & S_IFMT == S_IFDIR,
                  info.st_uid==geteuid(),info.st_mode & 0o077 == 0 else { throw DesktopError.message("冲突历史目录不安全，已停止保存") }
        }
        return path
    }
    private static func digest(_ bytes:Data)->String {
        SHA256.hash(data:bytes).map{String(format:"%02x",$0)}.joined()
    }
    private func archiveInputs(_ conflict:NoteConflictSnapshot,revision:Int,decision:String) throws {
        guard let root=try historyRoot(conflict.paperID,create:true) else { throw DesktopError.message("无法保存原稿") }
        var record=conflict.dictionary
        record["baseRevision"]=revision
        record["decision"]=decision
        record["created"]=ISO8601DateFormatter().string(from:Date())
        record["heads"]=conflict.heads.map { head -> [String:Any] in
            ["device":head.device,"revision":head.revision,"deleted":head.text==nil,"text":head.text ?? ""]
        }
        let bytes=try JSONSerialization.data(withJSONObject:record,options:.sortedKeys)
        let file=root.appendingPathComponent(Self.digest(bytes)+".json")
        if !FileManager.default.fileExists(atPath:file.path) {
            try bytes.write(to:file,options:.atomic)
            try FileManager.default.setAttributes([.posixPermissions:0o600],ofItemAtPath:file.path)
        }
        _ = try historyRecord(file, id:conflict.paperID)
    }
    private func historyRecord(_ url:URL,id:String) throws -> [String:Any] {
        var info=stat()
        guard lstat(url.path,&info)==0,info.st_mode & S_IFMT == S_IFREG,info.st_nlink==1,
              info.st_uid==geteuid(),info.st_mode & 0o077 == 0,info.st_size<=256*1024*1024 else {
            throw DesktopError.message("无法验证本机冲突原稿")
        }
        let data=try Data(contentsOf:url)
        guard Self.digest(data)+".json"==url.lastPathComponent,
              let record=try JSONSerialization.jsonObject(with:data) as? [String:Any],record["paperID"] as? String==id
        else { throw DesktopError.message("冲突历史摘要或论文编号不符") }
        return record
    }
    func history(id:String, offset:Int) throws -> [String:Any] {
        guard let root=try historyRoot(id,create:false) else { return ["count":0] }
        let files=try FileManager.default.contentsOfDirectory(at:root,includingPropertiesForKeys:[.creationDateKey])
            .filter{$0.pathExtension=="json"}.sorted {
                ((try? $0.resourceValues(forKeys:[.creationDateKey]).creationDate) ?? .distantPast) >
                ((try? $1.resourceValues(forKeys:[.creationDateKey]).creationDate) ?? .distantPast)
            }
        guard files.indices.contains(offset) else { return ["count":files.count] }
        var result=try historyRecord(files[offset],id:id)
        result["count"]=files.count
        return result
    }
    func resolveNoteConflict(paperID:String,strategy:NoteConflictMerger.Strategy,baseRevision:Int,expectedLocalNote:String?=nil) throws -> [String:Any] {
        guard let conflict=pendingNoteConflicts[paperID] else {
            throw DesktopError.message("未找到该文献的待处理笔记冲突，原笔记保持不变")
        }
        if let expectedLocalNote,expectedLocalNote != conflict.localNote {
            throw DesktopError.message("笔记冲突基线已变化，请先核对最新本机与远端冲突内容后再处理")
        }
        return try NoteConflictMerger.resolve(conflict,strategy:strategy,baseRevision:baseRevision,store:self)
    }
    func saveReading(id:String,state:[String:Any]) throws {
        var reading=value["readingState"] as? [String:[String:Any]] ?? [:]
        let old=value; var saved=state;saved["updatedAt"]=ISO8601DateFormatter().string(from:Date());reading[id]=saved; value["readingState"]=reading; do{try save()}catch{value=old;throw error}
    }
    func annotations(id:String)->[[String:Any]] { (value["annotations"] as? [String:[[String:Any]]])?[id] ?? [] }
    func saveAnnotation(id:String,annotation:[String:Any],remove:Bool=false) throws -> [[String:Any]] {
        var all=value["annotations"] as? [String:[[String:Any]]] ?? [:], entries=all[id] ?? []
        let key=annotation["id"] as? String ?? UUID().uuidString
        entries.removeAll{ $0["id"] as? String==key }
        if !remove { var entry=annotation; entry["id"]=key; if entry["createdAt"]==nil{entry["createdAt"]=ISO8601DateFormatter().string(from:Date())}; entries.append(entry) }
        all[id]=entries; let old=value; value["annotations"]=all
        do { try save(); return entries } catch { value=old; throw error }
    }
    func replaceAnnotations(id:String,entries:[[String:Any]]) throws {
        guard !id.isEmpty,entries.count<=100000 else{throw DesktopError.message("标注集合无效")}
        let old=value;var all=value["annotations"] as? [String:[[String:Any]]] ?? [:];all[id]=entries;value["annotations"]=all
        do{try save()}catch{value=old;throw error}
    }
    func rememberPaper(_ paper:[String:Any]) throws {
        guard let id=paper["id"] as? String else{throw DesktopError.message("文献身份缺失")}
        try Self.validatePaper(paper,id:id)
        let old=value;var papers:[String:[String:Any]]=[:]
        if let raw=value["personalPapers"]{guard let existing=raw as? [String:[String:Any]] else{throw DesktopError.message("个人文献索引损坏，未覆盖")};papers=existing}
        papers[id]=paper;value["personalPapers"]=papers
        do{try save()}catch{value=old;throw error}
    }
    func upsertJob(_ job:[String:Any]) throws {
        var jobs=value["jobs"] as? [[String:Any]] ?? []
        if let index=jobs.firstIndex(where:{$0["id"] as? String==job["id"] as? String}) { jobs[index]=job } else { jobs.insert(job,at:0) }
        let old=value;value["jobs"]=Array(jobs.prefix(1000)); do{try save()}catch{value=old;throw error}
    }
    func appendSession(_ session:[String:Any]) throws {
        var sessions=value["sessions"] as? [[String:Any]] ?? []
        if let index=sessions.firstIndex(where:{$0["id"] as? String==session["id"] as? String}) { sessions[index]=session } else { sessions.append(session) }
        let old=value;value["sessions"]=sessions; do{try save()}catch{value=old;throw error}
    }
    func session(_ id:String)->[String:Any]? { (value["sessions"] as? [[String:Any]])?.last{$0["id"] as? String==id} }
    func restorePersonal(_ object:[String:Any]) throws {
        guard Self.validPersonalHeader(object),object["notes"] is [String:Any],object["settings"] is [String:Any] else { throw DesktopError.message("备份个人资料合同不符") }
        try Self.validate(object);let old=value; value=object
        do {
            try save()
            let restoredNotes=value["notes"] as? [String:[String:Any]] ?? [:]
            pendingNoteConflicts=pendingNoteConflicts.filter { paperID, conflict in
                let text=restoredNotes[paperID]?["text"] as? String ?? ""
                return text==conflict.localNote
            }
        } catch { value=old; throw error }
    }
}

func sha256(_ data:Data)->String { SHA256.hash(data:data).map{String(format:"%02x",$0)}.joined() }
func htmlEscape(_ value:String)->String { value.replacingOccurrences(of:"&",with:"&amp;").replacingOccurrences(of:"<",with:"&lt;").replacingOccurrences(of:">",with:"&gt;").replacingOccurrences(of:"\"",with:"&quot;") }
