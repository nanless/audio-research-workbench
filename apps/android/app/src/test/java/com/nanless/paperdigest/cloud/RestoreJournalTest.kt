package com.nanless.paperdigest.cloud

import com.nanless.paperdigest.RootResearchDirectory
import java.nio.file.Files
import java.util.UUID
import org.junit.Assert.*
import org.junit.Test

class RestoreJournalTest {
    @Test fun restartBeforeAfterBothMovesAndCommit() {
        for (phase in 0..3) {
            val root = Files.createTempDirectory("restore-test").toFile().canonicalFile
            try {
                val current = RootResearchDirectory.resolve(root)
                current.resolve("data").writeText("old")
                val staged = Files.createTempDirectory(root.toPath(),".effective-restore-").toFile()
                staged.resolve("data").writeText("new")
                val before = root.resolve("PaperDigest-BeforeRestore-" + UUID.randomUUID())
                RestoreJournal.begin(current,staged,before) {}
                if (phase >= 1) check(current.renameTo(before))
                if (phase >= 2) check(staged.renameTo(current))
                if (phase >= 3) RestoreJournal.finish(current)
                repeat(2) {
                    assertEquals(if (phase == 3) "new" else "old",RootResearchDirectory.resolve(root).resolve("data").readText())
                }
                assertEquals(if (phase == 3) "old" else "new", (if (phase == 3) before else staged).resolve("data").readText())
            } finally { root.deleteRecursively() }
        }
    }
    @Test fun changedBackupCannotBecomeAnEmptyWorkspace() {
        val root = Files.createTempDirectory("restore-test").toFile().canonicalFile
        try {
            val current = RootResearchDirectory.resolve(root)
            val staged = Files.createTempDirectory(root.toPath(),".effective-restore-").toFile()
            val before = root.resolve("PaperDigest-BeforeRestore-" + UUID.randomUUID())
            RestoreJournal.begin(current,staged,before) {}
            check(current.renameTo(before))
            before.resolve("new").writeText("unexpected")
            assertTrue(runCatching { RootResearchDirectory.resolve(root) }.isFailure)
            assertFalse(current.exists())
            assertTrue(before.exists() && staged.exists() && RestoreJournal.pending(current))
        } finally { root.deleteRecursively() }
    }
}
