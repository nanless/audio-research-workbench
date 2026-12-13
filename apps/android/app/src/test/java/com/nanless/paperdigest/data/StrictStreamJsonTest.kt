package com.nanless.paperdigest.data

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.io.RandomAccessFile
import java.io.StringReader
import java.nio.file.Files

class StrictStreamJsonTest {
    private fun reader(text: String, chunk: Int = 8192) = StrictStreamJson(object : StringReader(text) {
        override fun read(target: CharArray, offset: Int, length: Int): Int =
            super.read(target, offset, minOf(chunk, length))
    })

    private fun parse(text: String): Any {
        val stream = reader(text)
        return stream.readValue(0).also { stream.expectEndDocument() }
    }

    @Test fun directSlicesRemainIndependentWhenTheBufferIsReused() {
        val long = "长文a".repeat(200_000)
        val text = """{"短键":["","a","语言","$long","尾"],"end":"done"}"""
        val result = parse(text) as JSONObject
        val values = result.getJSONArray("短键")
        assertEquals(listOf("", "a", "语言", long, "尾"), (0 until values.length()).map { values.getString(it) })
        assertEquals("done", result.getString("end"))
    }

    @Test fun rawAndEscapedPairsAndDelimitersSurviveRefills() {
        for (n in 8177..8193) {
            val pad = "x".repeat(n)
            for ((wire, value) in listOf(
                "" to "", "😀" to "😀", "\\uD83D\\uDE00" to "😀",
                "\\\"\\\\\\/\\b\\f\\n\\r\\t\\u0000" to "\"\\/\b\u000c\n\r\t\u0000"
            )) {
                val result = parse("[\"$pad$wire\",\"after\"]") as JSONArray
                assertEquals(pad + value, result.getString(0))
                assertEquals("after", result.getString(1))
            }
        }
        for (chunk in listOf(1, 2, 3, 7, 31)) {
            val stream = reader("\"a😀\\uD83D\\uDE00\\\"尾\"", chunk)
            assertEquals("a😀😀\"尾", stream.nextString())
            stream.expectEndDocument()
        }
    }

    @Test fun malformedLiteralsCannotHideBehindABulkPrefix() {
        for (pad in listOf("", "a".repeat(8190), "b".repeat(8191), "c".repeat(16384))) {
            val prefix = "\"" + pad
            for (bad in listOf("\uD800", "\uDC00", "\uD800a", "\uD800\\uDC00", "\\uD800\uDC00",
                "\\uDC00", "\\uD800\\u0041", "\\uFFＧ0", "\\u12", "\\uD800")) {
                assertThrows(IllegalArgumentException::class.java) { parse(prefix + bad + "\"") }
            }
            assertThrows(IllegalStateException::class.java) { parse(prefix + "\\x\"") }
            for (code in 0..31) {
                assertThrows(IllegalArgumentException::class.java) { parse(prefix + code.toChar() + "\"") }
            }
            for (end in listOf("", "\\", "\\u", "\\u123", "\\uD800\\u")) {
                assertThrows(IllegalArgumentException::class.java) { parse(prefix + end) }
            }
        }
    }

    @Test fun decodedDuplicateNamesTrailingContentAndLimitsStillFailClosed() {
        val pad = "k".repeat(8190)
        val duplicate = "{\"" + pad + "a\":0,\"$pad\\u0061\":1}"
        assertEquals("目录对象字段重复", assertThrows(IllegalArgumentException::class.java) { parse(duplicate) }.message)
        assertThrows(IllegalArgumentException::class.java) { parse("\"value\" \"extra\"") }
        assertThrows(IllegalArgumentException::class.java) { parse("[".repeat(65) + "\"x\"" + "]".repeat(65)) }
        assertEquals("目录JSON数值过长", assertThrows(IllegalArgumentException::class.java) { parse("1".repeat(65)) }.message)
    }

    @Test fun descriptorStringSlicesStillValidateEveryEscapeAndSurrogate() {
        fun field(body: String) = DesktopDetailsRepository.StrictJson
            .parseObjectText("{\"title\":\"" + body + "\"}", "state").getString("title")
        for (prefix in listOf("", "论文".repeat(4096))) {
            assertEquals(prefix, field(prefix))
            assertEquals(prefix + "🎵\n尾", field(prefix + "\\uD83C\\uDFB5\\n尾"))
            assertEquals(prefix + "🎵尾", field(prefix + "🎵尾"))
            for (bad in listOf("\n", "\uD800", "\uDC00", "\\uD800a", "\\u000x")) {
                assertThrows(IllegalArgumentException::class.java) { field(prefix + bad) }
            }
        }
    }

    @Test fun missingDetailDirectoryDoesNotAllowDanglingLink() {
        val root = Files.createTempDirectory("detail-dir-").toRealPath().toFile()
        try {
            val repo = DesktopDetailsRepository(root, root, { _, _ -> error("network") }, { _, _ -> error("network") })
            val state = DesktopDetailsRepository.ActiveDesktopState("snapshot", "commit", "epoch", emptyMap(), emptyMap())
            val papers = listOf(Paper.fromJson(JSONObject().put("id", "one").put("title", "one")))
            assertSame(papers, repo.enrichFromCachedDetails(papers, state))
            Files.createSymbolicLink(File(root, "desktop-details/papers").toPath(), File(root, "absent").toPath())
            assertThrows(IllegalArgumentException::class.java) { repo.enrichFromCachedDetails(papers, state) }
        } finally {
            root.deleteRecursively()
        }
    }

    @Test fun sparseDetailDirectoryRejectsLinkedFilesAndDirectoryReplacement() {
        val root = Files.createTempDirectory("sparse-details-").toRealPath().toFile()
        try {
            val repo = DesktopDetailsRepository(root, root, { _, _ -> error("network") }, { _, _ -> error("network") })
            val paper = Paper.fromJson(JSONObject().put("id", "one").put("title", "one"))
            val sha = "a".repeat(64)
            val binding = DesktopDetailsRepository.AppearanceBinding(
                "posts/one/", "one", "one", paper.id, null, "verified", null, null,
                "paper", "active", null, null, "one", DesktopDetailsRepository.FileDescriptor("one", 1, sha)
            )
            val state = DesktopDetailsRepository.ActiveDesktopState("snapshot", "commit", "epoch", emptyMap(), mapOf(paper.id to binding))
            val directory = Files.createDirectory(File(root, "desktop-details/papers").toPath())
            val leaf = directory.resolve("$sha.json")
            assertSame(paper, repo.enrichFromCachedDetails(listOf(paper), state).single())
            Files.createSymbolicLink(leaf, directory.resolve("missing"))
            assertThrows(IllegalArgumentException::class.java) { repo.enrichFromCachedDetails(listOf(paper), state) }
            Files.delete(leaf)
            Files.write(leaf, byteArrayOf(1))
            assertThrows(IllegalArgumentException::class.java) { repo.enrichFromCachedDetails(listOf(paper), state) }
            val switching = object : AbstractList<Paper>() {
                override val size = 1
                override fun get(index: Int): Paper {
                    Files.move(directory, directory.resolveSibling("old"))
                    Files.createDirectory(directory)
                    return paper
                }
            }
            assertThrows(IllegalArgumentException::class.java) { repo.enrichFromCachedDetails(switching, state) }
        } finally {
            root.deleteRecursively()
        }
    }

    @Test fun oversizedCachedCatalogIsRejectedBeforeParsingAndLeftIntact() {
        val root = Files.createTempDirectory("strict-stream-cache-").toRealPath().toFile()
        try {
            val personal = PersonalStore(root)
            val file = File(root, "PublishedLibrary/current.json")
            file.parentFile!!.mkdirs()
            val size = CatalogRepository.MAX_TOTAL.toLong() + 1
            RandomAccessFile(file, "rw").use { it.setLength(size) }
            val failure = assertThrows(IllegalArgumentException::class.java) {
                CatalogRepository(null, personal) { _, _ -> error("unexpected fetch") }
            }
            assertEquals("目录文件不可用或超过大小限制", failure.message)
            assertEquals(size, file.length())
        } finally {
            root.deleteRecursively()
        }
    }
}
