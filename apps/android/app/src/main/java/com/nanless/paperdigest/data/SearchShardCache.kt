package com.nanless.paperdigest.data

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS

/** Only content-addressed, replaceable search shards may be treated as misses. */
internal object SearchShardCache {
    fun checkPath(file: File) {
        generateSequence(file.absoluteFile) { it.parentFile }.forEach {
            require(!Files.isSymbolicLink(it.toPath())) { "目录分片路径不能含链接" }
        }
        require(Files.notExists(file.toPath(), NOFOLLOW_LINKS) || Files.isRegularFile(file.toPath(), NOFOLLOW_LINKS)) {
            "目录分片并非常规文件，已保留原路径"
        }
    }

    fun read(file: File, size: Int, hash: String): ByteArray? {
        require(size in 1..1024 * 1024 && file.name == "$hash.json" && hash.matches(Regex("[0-9a-f]{64}")))
        checkPath(file)
        if (!file.exists() || file.length() != size.toLong()) return null
        return Files.newInputStream(file.toPath(), NOFOLLOW_LINKS).use { input ->
            val bytes = ByteArray(size)
            var offset = 0
            while (offset < bytes.size) {
                val count = input.read(bytes, offset, bytes.size - offset)
                if (count <= 0) return null
                offset += count
            }
            bytes.takeIf { input.read() == -1 && sha256(it) == hash }
        }
    }
}
