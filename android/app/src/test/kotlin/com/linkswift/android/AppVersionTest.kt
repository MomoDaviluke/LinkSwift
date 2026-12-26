package com.linkswift.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AppVersionTest {
    @Test
    fun displayStripsDebugSuffixAndFallsBackWhenBlank() {
        assertEquals("2.0.0", AppVersion.display("2.0.0-debug"))
        assertEquals("2.0.0", AppVersion.display("2.0.0"))
        assertEquals("2.1.0", AppVersion.display(" 2.1.0 "))
        assertEquals("2.0.0", AppVersion.display(null))
        assertEquals("2.0.0", AppVersion.display("   "))
        assertEquals("2.0.0", AppVersion.FALLBACK)
    }

    @Test
    fun updateCheckFlowStartsIdleWithDisplayedVersion() {
        val flow = UpdateCheckFlow("2.0.0-debug") { throw IllegalStateException("must not be called") }
        assertEquals("2.0.0", flow.state.value.currentVersion)
        assertEquals(false, flow.state.value.checking)
        assertNull(flow.state.value.result)
    }
}
