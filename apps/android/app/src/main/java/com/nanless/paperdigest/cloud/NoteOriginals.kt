package com.nanless.paperdigest.cloud

import com.nanless.paperdigest.data.JsonFiles
import java.io.File
import java.nio.file.Files
import java.time.Instant
import java.util.UUID
import org.json.JSONObject

/** Device-private, separate from the portable research tree and pending uploads. */
internal class NoteOriginals(private val root: File, epoch: String, paper: String) {
    private val folder = File(root, "note-history-" + BackupCodec.hash((epoch + ":" + paper).toByteArray()))
    private val id = paper
    private fun checked() {
        BackupCodec.checkedDirectory(root)
        if (Files.exists(folder.toPath(),java.nio.file.LinkOption.NOFOLLOW_LINKS)) BackupCodec.checkedDirectory(folder)
    }

    fun preserve(conflict: NoteConflictItem, revision: Int, decision: String) {
        checked()
        require(conflict.paperId == id)
        if (!folder.exists()) require(folder.mkdir())
        BackupCodec.privateDirectory(folder)
        val name = UUID.randomUUID().toString()
        val record = JSONObject().put("original", conflict.json()).put("revision",revision)
            .put("decision",decision).put("savedAt",Instant.now().toString())
        val bytes = record.toString().toByteArray()
        require(bytes.size <= 32*1024*1024) { "冲突原稿过大，已暂停覆盖" }
        val file = File(folder, name + "-" + BackupCodec.hash(bytes) + ".json")
        require(!Files.exists(file.toPath(),java.nio.file.LinkOption.NOFOLLOW_LINKS))
        BackupCodec.atomicBytes(file,bytes)
        require(read(file).getJSONObject("original").getString("localNote") == conflict.localNote)
    }

    private fun read(file: File): JSONObject {
        val bytes = JsonFiles.read(file)
        require(file.name.endsWith("-" + BackupCodec.hash(bytes) + ".json")) { "原稿校验失败，未改写笔记" }
        val record = JSONObject(String(bytes, Charsets.UTF_8))
        require(record.getJSONObject("original").getString("paperId") == id)
        return record
    }
    fun list(): List<String> {
        checked()
        if (!folder.exists()) return emptyList()
        return requireNotNull(folder.listFiles()).filter { it.extension == "json" }.sortedByDescending { it.lastModified() }
            .map { it.name }
    }
    fun open(name:String): JSONObject {
        checked()
        require(name in list())
        return read(BackupCodec.checkedFile(folder,name))
    }
}
