package com.linkswift.core.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class SecretCodecTest {
    private class FakeCipher(available: Boolean = true) : SecretCipher {
        override val isAvailable: Boolean = available

        override fun encrypt(plaintext: String): String {
            val prefix = "fake-iv-12bb".toByteArray(Charsets.UTF_8)
            return Base64.getEncoder().encodeToString(prefix + plaintext.toByteArray(Charsets.UTF_8))
        }

        override fun decrypt(encoded: String): String {
            val all = Base64.getDecoder().decode(encoded)
            return String(all.copyOfRange(12, all.size), Charsets.UTF_8)
        }
    }

    @Test
    fun encodesWithEncEnvelopeAndRoundTrips() {
        val codec = SecretCodec(FakeCipher(), "test")
        val encoded = codec.encode("cookie-secret-value")
        assertTrue(encoded.startsWith("enc:"))
        assertFalse(encoded.contains("cookie-secret-value"))
        assertEquals("cookie-secret-value", codec.decode(encoded))
        assertTrue(codec.isEncryptionAvailable())
    }

    @Test
    fun emptyStringStaysEmpty() {
        val codec = SecretCodec(FakeCipher())
        assertEquals("", codec.encode(""))
        assertEquals("", codec.decode(""))
    }

    @Test
    fun fallsBackToPlainEnvelopeWithOneSanitizedWarning() {
        val warnings = mutableListOf<String>()
        val codec = SecretCodec(FakeCipher(available = false), "cookies") { warnings.add(it) }
        val encoded = codec.encode("fallback-secret-value")
        assertTrue(encoded.startsWith("plain:"))
        assertFalse(encoded.contains("fallback-secret-value"))
        assertEquals("fallback-secret-value", codec.decode(encoded))
        assertNull(codec.decode("enc:not-decryptable"))
        codec.encode("another-secret")
        assertEquals(1, warnings.size)
        assertFalse(warnings[0].contains("fallback-secret-value"))
        assertFalse(warnings[0].contains("another-secret"))
    }

    @Test
    fun rejectsUnknownEnvelopeAndEncryptedDataWithoutCipher() {
        val codec = SecretCodec(FakeCipher())
        assertNull(codec.decode("raw-unprefixed-secret"))
        val encrypted = codec.encode("token-value")
        val unavailable = SecretCodec(FakeCipher(available = false))
        assertNull(unavailable.decode(encrypted))
    }
}
