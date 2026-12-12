package com.nanless.paperdigest.cloud

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files

class TransferPrivacyTest {
    @Test fun receiptRequiresSameDestinationAndEpoch() {
        val root=Files.createTempDirectory("scope").toFile().canonicalFile
        try {
            assertFalse(TransferPrivacy.authorized(root,"a","1"))
            TransferPrivacy.authorize(root,"a","1")
            assertTrue(TransferPrivacy.authorized(root,"a","1"))
            assertFalse(TransferPrivacy.authorized(root,"b","1"))
            assertFalse(TransferPrivacy.authorized(root,"a","2"))
            TransferPrivacy.revoke(root)
            assertFalse(TransferPrivacy.authorized(root,"a","1"))
        } finally { root.deleteRecursively() }
    }
    @Test fun blockedFieldsAreNotSilentlyCopied() {
        for (key in listOf("api_key","Authorization","modelApiKey","webDavPassword")) {
            assertThrows(IllegalArgumentException::class.java) {
                TransferPrivacy.requireNoControlFields(JSONObject().put("settings",JSONObject().put(key,"synthetic")))
            }
        }
        TransferPrivacy.requireNoControlFields(JSONObject().put("notes",JSONObject().put("password","title")))
    }
}
