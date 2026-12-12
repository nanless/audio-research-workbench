package com.nanless.paperdigest.ui

import androidx.compose.runtime.*
import com.nanless.paperdigest.data.JsonFiles
import com.nanless.paperdigest.data.sha256
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.io.File
import java.nio.file.Files

/** Stored outside the portable workspace. Old drafts never become new workspace commands. */
internal data class ReaderDraft(val paper: String, val kind: String, val text: String, val revision: Int) {
    val key get() = "$kind:$paper"
    fun payload() = JSONObject().put("paperID", paper).put("kind", kind).put("text", text).put("baseRevision", revision)
}

internal class ReaderDrafts(private val parent: File, epoch: String, private val scope: CoroutineScope, private val ui: CoroutineDispatcher = Dispatchers.Main.immediate) {
    private val root = File(parent, "reader-drafts-" + sha256(epoch.toByteArray()))
    private val lock = Mutex()
    val entries = mutableStateMapOf<String, ReaderDraft>()
    var ready by mutableStateOf(false)
        private set
    var failed by mutableStateOf(false)
        private set

    private fun file(key: String) = File(root, sha256(key.toByteArray()) + ".json")
    suspend fun load() {
        if (ready) return
        val saved = withContext(Dispatchers.IO) {
            require(!Files.isSymbolicLink(root.toPath()))
            if (!root.exists()) emptyList() else requireNotNull(root.listFiles()).filter { it.extension == "json" }.map {
                val v = JSONObject(String(JsonFiles.read(it), Charsets.UTF_8))
                val d = ReaderDraft(v.getString("paperID"), v.getString("kind"), v.getString("text"), v.getInt("baseRevision"))
                require(d.kind in setOf("note", "question") && file(d.key) == it)
                d
            }
        }
        if (!ready) {
            entries.putAll(saved.associateBy { it.key })
            ready = true
            failed = false
        }
    }
    fun edit(draft: ReaderDraft) {
        check(ready)
        entries[draft.key] = draft
        persist(draft.key)
    }
    fun saved(draft: ReaderDraft) {
        if (entries[draft.key] == draft) {
            entries.remove(draft.key)
            persist(draft.key)
        }
    }
    private fun persist(key: String) {
        scope.launch(ui) {
            lock.withLock {
                val value = entries[key]
                try {
                    withContext(Dispatchers.IO) {
                        require(!Files.isSymbolicLink(root.toPath()))
                        if (value == null) Files.deleteIfExists(file(key).toPath())
                        else JsonFiles.write(file(key), value.payload())
                    }
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { failed = true }
            }
        }
    }
}

internal val LocalReaderDrafts = staticCompositionLocalOf<ReaderDrafts?> { null }
