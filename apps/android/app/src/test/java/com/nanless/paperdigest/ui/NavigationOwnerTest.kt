package com.nanless.paperdigest.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class NavigationOwnerTest {
    @Test fun highlightsOriginForAllEntryPoints() {
        val cases=listOf("session" to "tasks","reader" to "library","resources" to "library","settings" to "settings")
        for ((route,expected) in cases) assertEquals(expected,navigationOwner(route,"daily","library",false))
        for (section in listOf("daily","conference")) for(route in listOf("reader","resources"))
            assertEquals(section,navigationOwner(route,section,"aggregates",true))
    }
}
