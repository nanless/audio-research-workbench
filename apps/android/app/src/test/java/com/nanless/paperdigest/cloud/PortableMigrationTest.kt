package com.nanless.paperdigest.cloud

import java.io.File
import java.nio.file.Files
import java.util.Base64
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** Portable legacy vectors are data. Never execute the example script in the guide. */
class PortableMigrationTest {
    @Test fun readBothLegacyVectorsAndRoundTripOriginalFiles() {
        val doc = File("../../../docs/android-cloud-portable-fixtures.md").readLines()
        val p01 = doc.first { it.startsWith("{\"contract\":\"paperdigest-backup-v2\"") }.toByteArray()
        assertEquals("950f67a2b59f41c8d664ac33a799081729f1f4f439258b9212549420cb782d62",BackupCodec.hash(p01))
        val original=JSONObject(String(p01)).getJSONArray("files")
        val binary=ByteArray(6*1024*1024){ (it%251).toByte() }
        val p02=String(p01).replace(original.getJSONObject(0).getString("data"), Base64.getEncoder().encodeToString(binary))
            .replace(original.getJSONObject(0).getString("sha256"),BackupCodec.hash(binary)).toByteArray()
        assertEquals("c085074731741f5a62b02949e4ae30ce7c355668b63ce6c827b230db2c366455",BackupCodec.hash(p02))
        val cut=8*1024*1024
        assertEquals("77a3035e5154e2bb1d810bf13ca13e11913bfe7674309e1a0c42afb2c1098140",BackupCodec.hash(p02.copyOfRange(0,cut)))
        assertEquals("f98accd18c78fa1c47c197ed9ec85bfdadd1b68fd21998e4cf19156b66d1f5e0",BackupCodec.hash(p02.copyOfRange(cut,p02.size)))
        for (bytes in listOf(p01,p02)) {
            val parent=Files.createTempDirectory("portable-compat").toFile().canonicalFile
            try {
                val first=BackupCodec.stage(bytes.inputStream(),parent)
                val out=parent.resolve("roundtrip.paperdigest")
                BackupCodec.capture(first.directory,out)
                val second=BackupCodec.stage(out.inputStream(),parent)
                first.entries.forEach { item ->
                    assertEquals(item.sha256,BackupCodec.hash(BackupCodec.checkedFile(second.directory,item.path)))
                }
                val truncated=bytes.copyOf(bytes.size-4)
                assertTrue(runCatching{BackupCodec.stage(truncated.inputStream(),parent)}.isFailure)
                assertEquals(BackupCodec.hash(bytes),first.encodedSHA256)
            } finally { parent.deleteRecursively() }
        }
    }
}
