package com.nanless.paperdigest.data

import org.junit.Assert.*
import org.junit.Test
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.nio.file.Files

class SearchShardCacheTest {
    @Test fun onlyRegularCorruptShardsCanBeReplaced() {
        val root = Files.createTempDirectory("shards").toFile().canonicalFile
        val data = "[1]".toByteArray()
        val hash = sha256(data)
        val shard = root.resolve("index/$hash.json")
        fun read() = SearchShardCache.read(shard, data.size, hash)
        try {
            assertNull(read())
            for (bad in listOf(ByteArray(1048577), "[2]".toByteArray(), byteArrayOf(1))) {
                JsonFiles.write(shard, bad)
                assertNull(read())
                JsonFiles.write(shard, data)
                assertArrayEquals(data, read())
            }
            val target = root.resolve("target").apply { writeBytes(data) }
            shard.delete()
            Files.createSymbolicLink(shard.toPath(), target.toPath())
            assertThrows(IllegalArgumentException::class.java) { read() }
            shard.delete()
            shard.parentFile!!.delete()
            Files.createSymbolicLink(shard.parentFile!!.toPath(), root.toPath())
            try { assertThrows(IllegalArgumentException::class.java) { read() } }
            finally { Files.delete(shard.parentFile!!.toPath()) }
            assertArrayEquals(data, target.readBytes())
        } finally { root.deleteRecursively() }
    }

    @Test fun aBadShardIsRepairedOnceAndFailedReplacementCannotAdvanceCatalog() = runBlocking {
        val root = Files.createTempDirectory("catalog-repair").toFile().canonicalFile
        try {
            val shard=requireNotNull(javaClass.classLoader!!.getResourceAsStream("aggregate-daily24-links-rows.json")).use { it.readBytes() }
            val hash=sha256(shard)
            val name="search-index/part-0001-${hash.take(12)}.json"
            val count=JSONArray(String(shard)).length()
            val descriptor=JSONObject().put("url",name).put("sha256",hash).put("bytes",shard.size).put("recordCount",count)
            val manifest=JSONObject().put("contract","paper-search-index-manifest-v1").put("recordCount",count)
                .put("totalBytes",shard.size).put("shards",JSONArray().put(descriptor))
            var reads=0
            var replacement=shard
            val repo=CatalogRepository(null,PersonalStore(root)) { url,_ ->
                when(url) {
                    CatalogRepository.SITE+"index.json" -> manifest.toString().toByteArray()
                    CatalogRepository.SITE+name -> { reads++; replacement }
                    else -> throw PublishedHttpStatus(404)
                }
            }
            val cache=root.resolve("PublishedLibrary/index/$hash.json")
            repo.sync()
            for(bad in listOf(ByteArray(1048577),ByteArray(shard.size),shard.copyOf(shard.size-1))) {
                JsonFiles.write(cache,bad)
                val before=reads
                repo.sync()
                assertArrayEquals(shard,cache.readBytes())
                repo.sync()
                assertEquals(before+1,reads)
            }
            JsonFiles.write(cache,byteArrayOf(1))
            val stamp=repo.epoch()
            replacement=ByteArray(shard.size)
            assertTrue(runCatching{repo.sync()}.isFailure)
            assertEquals(stamp,repo.epoch())
            replacement=shard
            descriptor.put("recordCount",count+1)
            manifest.put("recordCount",count+1)
            assertTrue(runCatching{repo.sync()}.isFailure)
            assertArrayEquals(byteArrayOf(1),cache.readBytes())
            assertEquals(stamp,repo.epoch())
        } finally { root.deleteRecursively() }
    }
}
