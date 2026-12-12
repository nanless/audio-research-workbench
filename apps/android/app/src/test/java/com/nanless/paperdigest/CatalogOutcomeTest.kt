package com.nanless.paperdigest

import com.nanless.paperdigest.data.*
import org.junit.Assert.*
import org.junit.Test

class CatalogOutcomeTest {
    @Test fun distinguishTransientFailureFromWithdrawalAndInvalidData() {
        for (failure in listOf(PublishedHttpStatus(404),PublishedHttpStatus(410), IllegalArgumentException("SHA"),javax.net.ssl.SSLException("TLS"))) {
            assertEquals(CatalogOutcome.FAILED,catalogFailure(failure))
            assertFalse(mayShowPreviousArticle(failure,true))
        }
        for (failure in listOf(PublishedHttpStatus(503),java.net.SocketTimeoutException(),AppFailure("dns","offline"))) {
            assertEquals(CatalogOutcome.TRANSIENT,catalogFailure(failure))
            assertTrue(mayShowPreviousArticle(failure,false))
        }
    }
}
