package com.nanless.paperdigest.ui

import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files

class ReaderDraftsTest {
    @Test fun survivesRestartAndRejectsStaleSaveAcrossWorkspaces() = runBlocking {
        val directory = Files.createTempDirectory("reader-drafts").toFile().canonicalFile
        try {
            fun book(epoch: String) = ReaderDrafts(directory, epoch, this, Dispatchers.Unconfined)
            val first = book("A")
            first.load()
            val sample = ReaderDraft("same","question","old",0)
            first.edit(sample)
            first.edit(sample.copy(text="new"))
            first.saved(sample)
            repeat(100) { first.edit(ReaderDraft("$it","note","问".repeat(4000),it)) }
            coroutineContext.job.children.toList().joinAll()
            val second = book("B")
            second.load()
            assertTrue(second.entries.isEmpty())
            val reopened = book("A")
            reopened.load()
            assertEquals(101,reopened.entries.size)
            assertEquals("new", reopened.entries.getValue(sample.key).text)
            assertEquals(99, reopened.entries.getValue("note:99").revision)
            reopened.saved(sample.copy(text="new"))
            coroutineContext.job.children.toList().joinAll()
            val again = book("A")
            again.load()
            assertEquals(100,again.entries.size)
            assertFalse(again.entries.containsKey(sample.key))
        } finally { directory.deleteRecursively() }
    }
}
