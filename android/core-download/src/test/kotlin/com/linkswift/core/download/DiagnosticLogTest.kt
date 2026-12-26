package com.linkswift.core.download

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DiagnosticLogTest {
    @Test
    fun redactsSecretsAndKeepsRingBufferBounded() {
        val log = DiagnosticLog(maxEntries = 3, clockMs = { 0L })
        log.record("GET https://drive-pc.quark.cn/file?x=1&token=secretToken123 Cookie: __puus=topSecretCookie")
        log.record("Authorization: headerSecret456")
        log.record("任务 task-1 下载完成 bytes=100")
        val first = log.snapshot()
        assertEquals(3, first.size)
        assertFalse(first.any { it.contains("secretToken123") })
        assertFalse(first.any { it.contains("topSecretCookie") })
        assertFalse(first.any { it.contains("headerSecret456") })
        assertTrue(first.any { it.contains("x=1") })
        assertTrue(first.any { it.contains("task-1") })

        log.record("任务 task-2 下载完成 bytes=200")
        val second = log.snapshot()
        assertEquals(3, second.size)
        assertTrue(second.any { it.contains("task-2") })
        assertTrue(second.any { it.contains("task-1") })
        assertFalse(second.any { it.contains("x=1") })
        log.clear()
        assertTrue(log.snapshot().isEmpty())
    }
}
