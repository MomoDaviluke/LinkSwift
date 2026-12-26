package com.linkswift.core.auth

import com.linkswift.core.model.PanId
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64

class DriverAuthStoreTest {
    @get:Rule
    val temp = TemporaryFolder()

    private class FakeCipher(private val available: Boolean = true) : SecretCipher {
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

    private fun file() = File(temp.root, "driver-auth.json")
    private fun store(cipher: SecretCipher = FakeCipher()) =
        DriverAuthStore(file(), SecretCodec(cipher, "auth"))

    @Test
    fun storesOauthAndExtrasEncryptedAndSurvivesRestart() {
        val auth = store()
        auth.saveOAuth(
            PanId.QUARK,
            OAuthCredentials(
                accessToken = "quarkAccessSecret",
                refreshToken = "quarkRefreshSecret",
                expiresAtEpochMs = 123456789L,
                extras = mapOf("uid" to "quarkUidSecret")
            )
        )
        auth.saveBaiduAccessToken("baiduTokenSecret")
        val extra: JsonObject = buildJsonObject {
            put("device", "phone")
            put("note", "nestedSecretValue")
        }
        auth.setJsonObject(PanId.BAIDU, "extra", extra)

        val disk = file().readText()
        assertFalse(disk.contains("quarkAccessSecret"))
        assertFalse(disk.contains("quarkRefreshSecret"))
        assertFalse(disk.contains("baiduTokenSecret"))
        assertFalse(disk.contains("quarkUidSecret"))
        assertFalse(disk.contains("nestedSecretValue"))
        assertTrue(disk.contains("enc:"))

        val reopened = store()
        val oauth = reopened.getOAuth(PanId.QUARK)
        assertNotNull(oauth)
        assertEquals("quarkAccessSecret", oauth!!.accessToken)
        assertEquals("quarkRefreshSecret", oauth.refreshToken)
        assertEquals("quarkUidSecret", oauth.extras["uid"])
        assertEquals("baiduTokenSecret", reopened.getBaiduAccessToken())
        assertEquals("phone", reopened.getJsonObject(PanId.BAIDU, "extra")?.get("device")?.toString()?.trim('"'))
    }

    @Test
    fun invalidatesOnlyMatchingBaiduToken() {
        val auth = store()
        auth.saveBaiduAccessToken("token-A")
        assertFalse(auth.invalidateBaiduTokenIfMatches("token-B"))
        assertEquals("token-A", auth.getBaiduAccessToken())
        assertTrue(auth.invalidateBaiduTokenIfMatches("token-A"))
        assertEquals("", auth.getBaiduAccessToken())
        assertFalse(file().readText().contains("token-A"))
    }

    @Test
    fun clearsPanWithoutTouchingOtherPans() {
        val auth = store()
        auth.setSecret(PanId.QUARK, "access_token", "quark-token")
        auth.setSecret(PanId.BAIDU, "access_token", "baidu-token")
        assertTrue(auth.clearPan(PanId.QUARK))
        assertNull(auth.getSecret(PanId.QUARK, "access_token"))
        assertEquals("baidu-token", auth.getSecret(PanId.BAIDU, "access_token"))
        auth.clearAll()
        assertTrue(auth.getSecrets(PanId.BAIDU).isEmpty())
    }

    @Test
    fun preservesLockedPanCiphertextAcrossOtherPanWritesAndRestoresAfterUnlock() {
        val availableCipher = FakeCipher(available = true)
        val lockedCipher = FakeCipher(available = false)
        val initial = store(availableCipher)
        initial.saveOAuth(
            PanId.QUARK,
            OAuthCredentials(
                accessToken = "quarkLockedAccess",
                refreshToken = "quarkLockedRefresh",
                expiresAtEpochMs = 999L
            )
        )
        initial.saveBaiduAccessToken("baiduLockedToken")
        val before = Json.parseToJsonElement(file().readText()).jsonObject["pans"]!!.jsonObject
        val quarkEncoded = before["QUARK"]!!.jsonPrimitive.content
        val baiduEncoded = before["BAIDU"]!!.jsonPrimitive.content
        assertTrue(quarkEncoded.startsWith("enc:"))
        assertTrue(baiduEncoded.startsWith("enc:"))

        val locked = store(lockedCipher)
        assertNull(locked.getOAuth(PanId.QUARK))
        assertEquals("", locked.getBaiduAccessToken())
        locked.setSecret(PanId.UC, "access_token", "ucTokenWhileLocked")

        val afterWrite = Json.parseToJsonElement(file().readText()).jsonObject["pans"]!!.jsonObject
        assertEquals(quarkEncoded, afterWrite["QUARK"]!!.jsonPrimitive.content)
        assertEquals(baiduEncoded, afterWrite["BAIDU"]!!.jsonPrimitive.content)
        assertTrue(afterWrite["UC"]!!.jsonPrimitive.content.startsWith("plain:"))

        val unlocked = store(availableCipher)
        assertEquals("quarkLockedAccess", unlocked.getOAuth(PanId.QUARK)?.accessToken)
        assertEquals("quarkLockedRefresh", unlocked.getOAuth(PanId.QUARK)?.refreshToken)
        assertEquals("baiduLockedToken", unlocked.getBaiduAccessToken())
        assertEquals("ucTokenWhileLocked", unlocked.getSecret(PanId.UC, "access_token"))

        val lockedAgain = store(lockedCipher)
        assertTrue(lockedAgain.clearPan(PanId.BAIDU))
        val afterClear = Json.parseToJsonElement(file().readText()).jsonObject["pans"]!!.jsonObject
        assertFalse(afterClear.containsKey("BAIDU"))
        assertTrue(afterClear.containsKey("QUARK"))
        val finalStore = store(availableCipher)
        assertEquals("quarkLockedAccess", finalStore.getOAuth(PanId.QUARK)?.accessToken)
        assertEquals("", finalStore.getBaiduAccessToken())
    }
}
