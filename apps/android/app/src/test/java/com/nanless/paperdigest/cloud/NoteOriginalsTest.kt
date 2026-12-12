package com.nanless.paperdigest.cloud

import java.nio.file.Files
import org.junit.Assert.*
import org.junit.Test

class NoteOriginalsTest {
    private val a="00000000-0000-4000-8000-000000000011"
    private val b="00000000-0000-4000-8000-000000000022"
    private val c="00000000-0000-4000-8000-000000000033"
    private fun vector(x:String,y:String) = NoteConflictItem("paper",x,y,b,1,
        heads=listOf(NoteHead(c,3,y),NoteHead(b,1,y),NoteHead(a,2,x)))

    @Test fun swiftGoldenBytes() {
        // SHA-256 from the Mac NoteConflictMerger.merge function on these inputs.
        val hashes=listOf(
            "eac7be70d3bb35e7ffbe8ba9ebecbb93c17705d099086c36c4c1d0ab9da0c3eb",
            "71530d4c49f12c489dcfc7d6d1b46d53546ca05bfd1775392c9a42b9b7944bbb",
            "33e3580c093111e1c4cac922872c40371f7896bb3fa4e23be5840bd1834fc622",
            "82cc27500b5c318d71cf0433135a94eeb788467aba903bf844d4dbb4b21332e8",
            "113e9669fa8c121059ec31e94438f20bb3445e0e530ca8e46243f93651e30e7c"
        )
        val cases=listOf("Mac 本机并发推导笔记" to "Android 远端并发实验记录","" to "乙","甲" to "",
            "é\r\n" to "e\u0301\n","--- 并发笔记（设备 UUID · 版本 N）---\n" to "甲\n\n")
        cases.forEachIndexed { index,(x,y) ->
            val item=vector(x,y)
            for (version in listOf(item,item.copy(localNote=y,remoteNote=x,remoteDeviceId=a,remoteRevision=2,heads=item.heads.reversed()))) {
                assertEquals(hashes[index],BackupCodec.hash(NoteConflictMerger.resolve(version,NoteConflictStrategy.MERGE_BOTH).toByteArray()))
            }
        }
    }

    @Test fun historyRetainsDeletionAndEmptyNoteSeparatelyAndRejectsTampering() {
        val root=Files.createTempDirectory("note-history").toFile().canonicalFile
        try {
            val item=vector("","乙").copy(heads=listOf(NoteHead(c,3,null),NoteHead(b,1,"乙"),NoteHead(a,2,"")))
            val store=NoteOriginals(root,"old","paper")
            store.preserve(item,2,"MERGE_BOTH")
            val reopened=NoteOriginals(root,"old","paper")
            val name=reopened.list().single()
            assertEquals(item,NoteConflictItem.fromJson(reopened.open(name).getJSONObject("original")))
            assertTrue(NoteOriginals(root,"new","paper").list().isEmpty())
            root.walk().single { it.name == name }.appendText(" ")
            assertTrue(runCatching { reopened.open(name) }.isFailure)
        } finally { root.deleteRecursively() }
    }
}
