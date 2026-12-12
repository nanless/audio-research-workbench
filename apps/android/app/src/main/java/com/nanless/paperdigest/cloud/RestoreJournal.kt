package com.nanless.paperdigest.cloud

import com.nanless.paperdigest.data.JsonFiles
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.security.MessageDigest
import java.util.UUID
import org.json.JSONObject

/** The journal lives beside, never inside, either portable workspace.
 * Until initialize and journal removal both succeed the old tree is authoritative.
 * The names on disk are the transaction phase; an ambiguous phase is never guessed.
 */
internal object RestoreJournal {
    private fun journal(current: File) = File(current.parentFile, ".${current.name}.restore.pending")
    private fun present(file: File) = !Files.notExists(file.toPath(), NOFOLLOW_LINKS)
    private fun identity(dir: File, check: () -> Unit = {}): String {
        BackupCodec.checkedDirectory(dir)
        val digest = MessageDigest.getInstance("SHA-256")
        Files.walk(dir.toPath()).use { files ->
            files.sorted().forEach { path ->
                check()
                val kind = when {
                    Files.isDirectory(path, NOFOLLOW_LINKS) -> "D"
                    Files.isRegularFile(path, NOFOLLOW_LINKS) -> BackupCodec.hash(path.toFile(), check)
                    else -> error("恢复目录含链接或特殊文件，原资料保留")
                }
                digest.update(kind.toByteArray())
                digest.update(dir.toPath().relativize(path).toString().toByteArray())
                digest.update(0.toByte())
            }
        }
        return BackupCodec.hash(digest.digest())
    }

    fun begin(current: File, staged: File, before: File, check: () -> Unit) {
        require(!present(journal(current)) && !present(before)) { "仍有未完成的恢复，请先核对本机副本" }
        require(current.parentFile == staged.parentFile && current.parentFile == before.parentFile)
        val data = JSONObject().put("before", before.name).put("staged",staged.name)
            .put("oldSHA",identity(current,check)).put("newSHA",identity(staged,check))
        check()
        BackupCodec.atomicJSON(journal(current),data)
    }
    fun finish(current: File) = Files.delete(journal(current).toPath())
    fun pending(current: File) = present(journal(current))

    fun recover(current: File) {
        if (!pending(current)) return
        val data = JSONObject(String(JsonFiles.read(journal(current),4096),Charsets.UTF_8))
        val before = File(current.parentFile,data.getString("before"))
        val staged = File(current.parentFile,data.getString("staged"))
        require(before.parentFile == current.parentFile && staged.parentFile == current.parentFile)
        val prefix = current.name + "-BeforeRestore-"
        require(before.name.startsWith(prefix) && UUID.fromString(before.name.removePrefix(prefix)).toString() == before.name.removePrefix(prefix))
        require(staged.name.matches(Regex("[.]effective-restore-[0-9]+")))
        val old = data.getString("oldSHA")
        val incoming = data.getString("newSHA")
        if (present(staged)) require(identity(staged) == incoming)
        if (!present(before)) {
            require(present(current) && identity(current) == old)
        } else {
            require(identity(before) == old)
            if (present(current)) {
                require(!present(staged) && identity(current) == incoming)
                Files.move(current.toPath(), staged.toPath(), ATOMIC_MOVE)
            }
            require(present(staged))
            Files.move(before.toPath(),current.toPath(),ATOMIC_MOVE)
        }
        finish(current)
    }
}
