package com.linkswift.core.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SensitiveDataTest {
    @Test
    fun scrubsSensitiveQueryParamsButKeepsSpHint() {
        val cleaned = SensitiveData.scrubUrl(
            "https://cdn.example.com/file?sp=2048&name=a.bin&token=plainSecretValue"
        )
        assertEquals("https://cdn.example.com/file?sp=2048&name=a.bin", cleaned)
        assertFalse(cleaned.contains("plainSecretValue"))
        assertFalse(cleaned.contains("sig=abc"))
    }

    @Test
    fun stripsEmbeddedCredentials() {
        assertNull(
            SensitiveData.stripSensitiveQueryParams(
                "https://user:pa55word@cdn.example.com/a?token=x"
            )
        )
        assertEquals(
            "https://cdn.example.com/a",
            SensitiveData.scrubUrl("https://user:pa55word@cdn.example.com/a?token=secret")
        )
    }

    @Test
    fun redactsHeadersAndLogs() {
        val headers = mapOf(
            "Cookie" to "sessionid=topsecret",
            "Authorization" to "Bearer abc.def",
            "Referer" to "https://pan.quark.cn/s/abc?token=leak",
            "User-Agent" to PanAccelerationPolicies.QUARK_DOWNLOAD_UA
        )
        val redacted = SensitiveData.redactHeaders(headers)
        assertEquals("***", redacted["Cookie"])
        assertEquals("***", redacted["Authorization"])
        assertEquals("https://pan.quark.cn/s/abc", redacted["Referer"])
        assertEquals(PanAccelerationPolicies.QUARK_DOWNLOAD_UA, redacted["User-Agent"])

        val log = SensitiveData.redactForLog(
            "GET https://drive-pc.quark.cn/file?x=1&token=secretToken456 Cookie: sessionid=topsecret Authorization: Bearer xyz"
        )
        assertFalse(log.contains("topsecret"))
        assertFalse(log.contains("secretToken456"))
        assertFalse(log.contains("Bearer xyz"))
        assertTrue(log.contains("x=1"))
    }

    @Test
    fun detectsQuarkSpSpeedHintOnlyForQuark() {
        val hint = ServerSpeedCapDetector.detect(PanId.QUARK, "https://cdn.quark.cn/f?sp=2048")
        assertEquals(2048, hint?.perStreamKbps)
        assertTrue(hint!!.label.contains("sp=2048"))
        assertNull(ServerSpeedCapDetector.detect(PanId.BAIDU, "https://cdn.baidu.com/f?sp=2048"))
        assertNull(ServerSpeedCapDetector.detect(PanId.QUARK, "https://cdn.quark.cn/f?sp=0"))
    }

    @Test
    fun panAccelerationDefaultsDoNotOverrideCallerHeaders() {
        val headers = PanAccelerationPolicies.applyHeaderDefaults(mapOf("user-agent" to "custom"), PanId.QUARK)
        assertEquals("custom", headers["user-agent"])
        assertEquals("https://pan.quark.cn/", headers["Referer"])
        assertEquals(24, PanAccelerationPolicies.targetThreads(PanId.QUARK, 8))
        assertEquals(64, PanAccelerationPolicies.targetThreads(PanId.QUARK, 8, 128))
        assertEquals(48, PanAccelerationPolicies.targetThreads(PanId.UC, 8))
        assertEquals(48, PanId.UC.defaultThreads)
    }

    @Test
    fun fileIdValidatorAlignsMcloudLengthLimitWithDriver() {
        assertTrue(FileIdValidator.isValid(PanId.MCLOUD, "a".repeat(256)))
        assertFalse(FileIdValidator.isValid(PanId.MCLOUD, "a".repeat(257)))
        assertFalse(FileIdValidator.isValid(PanId.MCLOUD, "a/b"))
        assertFalse(FileIdValidator.isValid(PanId.MCLOUD, ".."))
        assertTrue(FileIdValidator.isValid(PanId.TCLOUD, "-123456"))
    }
}
