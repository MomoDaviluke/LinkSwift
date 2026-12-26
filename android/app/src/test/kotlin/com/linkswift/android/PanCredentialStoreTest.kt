package com.linkswift.android

import com.linkswift.core.auth.DriverAuthStore
import com.linkswift.core.auth.SecretCipher
import com.linkswift.core.auth.SecretCodec
import com.linkswift.core.driver.AliyunCredentials
import com.linkswift.core.driver.XunleiCredentials
import com.linkswift.core.model.PanId
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64

class PanCredentialStoreTest {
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

    private fun authStore(file: File, cipher: SecretCipher = FakeCipher()): DriverAuthStore =
        DriverAuthStore(file, SecretCodec(cipher, "auth"))

    @Test
    fun tokenCredentialRulesValidateAndNormalizeAllFiveTokenPans() {
        val baidu = PanTokenCredentialRules.normalize(
            PanId.BAIDU,
            TokenCredentialInput(accessToken = "  baiduToken  ", refreshToken = "ignored")
        )
        assertEquals("baiduToken", baidu.accessToken)
        assertNull(baidu.refreshToken)

        val aliyun = PanTokenCredentialRules.normalize(
            PanId.ALIYUN,
            TokenCredentialInput(accessToken = " aliyunToken ", refreshToken = " aliyunRefresh ")
        )
        assertEquals("aliyunToken", aliyun.accessToken)
        assertEquals("aliyunRefresh", aliyun.refreshToken)

        val pan123 = PanTokenCredentialRules.normalize(
            PanId.PAN123,
            TokenCredentialInput(accessToken = " authorToken ", loginUuid = " login-uuid ")
        )
        assertEquals("authorToken", pan123.accessToken)
        assertEquals("login-uuid", pan123.loginUuid)

        val xunlei = PanTokenCredentialRules.normalize(
            PanId.XUNLEI,
            TokenCredentialInput(
                accessToken = "xunleiToken",
                refreshToken = "xunleiRefresh",
                clientId = "client-1",
                deviceId = "device-1",
                loginUuid = "ignored"
            )
        )
        assertEquals("xunleiRefresh", xunlei.refreshToken)
        assertEquals("client-1", xunlei.clientId)
        assertEquals("device-1", xunlei.deviceId)
        assertNull(xunlei.loginUuid)

        val guangya = PanTokenCredentialRules.normalize(
            PanId.GUANGYA,
            TokenCredentialInput(
                accessToken = "guangyaToken",
                captchaToken = "captcha-1",
                deviceId = "gy-device-1",
                refreshToken = "ignored"
            )
        )
        assertEquals("captcha-1", guangya.captchaToken)
        assertEquals("gy-device-1", guangya.deviceId)
        assertNull(guangya.refreshToken)

        assertThrows(IllegalArgumentException::class.java) {
            PanTokenCredentialRules.normalize(PanId.BAIDU, TokenCredentialInput("   "))
        }
        assertThrows(IllegalArgumentException::class.java) {
            PanTokenCredentialRules.normalize(PanId.XUNLEI, TokenCredentialInput("bad\ntoken"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            PanTokenCredentialRules.normalize(PanId.ALIYUN, TokenCredentialInput("has space"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            PanTokenCredentialRules.normalize(
                PanId.PAN123,
                TokenCredentialInput("x".repeat(PanTokenCredentialRules.MAX_TOKEN_LENGTH + 1))
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            PanTokenCredentialRules.normalize(PanId.QUARK, TokenCredentialInput("not-a-token-pan"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            PanTokenCredentialRules.normalize(PanId.WEBDAV, TokenCredentialInput("not-a-token-pan"))
        }
    }

    @Test
    fun savesAllTokenPansEncryptedAtRestAndRestoresAfterRestart() = runBlocking {
        val file = File(temp.root, "driver-auth.json")
        val store = PanCredentialStore(authStore(file))
        store.saveTokenCredentials(PanId.BAIDU, TokenCredentialInput("baiduSecretToken"))
        store.saveTokenCredentials(
            PanId.ALIYUN,
            TokenCredentialInput("aliyunSecretToken", refreshToken = "aliyunRefreshSecret")
        )
        store.saveTokenCredentials(
            PanId.PAN123,
            TokenCredentialInput("pan123SecretToken", loginUuid = "login-uuid-123")
        )
        store.saveTokenCredentials(
            PanId.XUNLEI,
            TokenCredentialInput(
                "xunleiSecretToken",
                refreshToken = "xunleiRefreshSecret",
                clientId = "client-id-x",
                deviceId = "device-id-x"
            )
        )
        store.saveTokenCredentials(
            PanId.GUANGYA,
            TokenCredentialInput(
                "guangyaSecretToken",
                captchaToken = "captcha-token-x",
                deviceId = "gy-device-x"
            )
        )
        store.saveTcloudToken("tcloudCachedTokenSecret")

        val disk = file.readText()
        for (secret in listOf(
            "baiduSecretToken",
            "aliyunSecretToken",
            "aliyunRefreshSecret",
            "pan123SecretToken",
            "login-uuid-123",
            "xunleiSecretToken",
            "xunleiRefreshSecret",
            "client-id-x",
            "device-id-x",
            "guangyaSecretToken",
            "captcha-token-x",
            "gy-device-x",
            "tcloudCachedTokenSecret"
        )) {
            assertFalse("disk must not contain $secret", disk.contains(secret))
        }
        assertTrue(disk.contains("enc:"))

        val reopened = PanCredentialStore(authStore(file))
        assertEquals("baiduSecretToken", reopened.getBaiduAccessToken())
        val aliyun = reopened.getAliyunCredentials()
        assertNotNull(aliyun)
        assertEquals("aliyunSecretToken", aliyun!!.accessToken)
        assertEquals("aliyunRefreshSecret", aliyun.refreshToken)
        assertEquals("Bearer", aliyun.tokenType)
        val pan123 = reopened.getPan123Credentials()
        assertNotNull(pan123)
        assertEquals("pan123SecretToken", pan123!!.authorToken)
        assertEquals("login-uuid-123", pan123.loginUuid)
        val xunlei = reopened.getXunleiCredentials()
        assertNotNull(xunlei)
        assertEquals("xunleiSecretToken", xunlei!!.accessToken)
        assertEquals("xunleiRefreshSecret", xunlei.refreshToken)
        assertEquals("client-id-x", xunlei.clientId)
        assertEquals("device-id-x", xunlei.deviceId)
        val guangya = reopened.getGuangyaCredentials()
        assertNotNull(guangya)
        assertEquals("guangyaSecretToken", guangya!!.accessToken)
        assertEquals("captcha-token-x", guangya.captchaToken)
        assertEquals("gy-device-x", guangya.deviceId)
        assertEquals("tcloudCachedTokenSecret", reopened.getTcloudToken())
    }

    @Test
    fun serializedWritesKeepLatestValueAndCorruptJsonReturnsNull() = runBlocking {
        val file = File(temp.root, "ordered-auth.json")
        val auth = authStore(file)
        val store = PanCredentialStore(auth)
        repeat(8) { index ->
            store.saveAliyunCredentials(AliyunCredentials(accessToken = "token-$index"))
        }
        assertEquals("token-7", store.getAliyunCredentials()?.accessToken)

        store.saveTcloudToken("cached-1")
        store.saveTcloudToken("cached-2")
        assertEquals("cached-2", store.getTcloudToken())
        store.clearTcloudToken()
        assertNull(store.getTcloudToken())

        auth.setSecret(PanId.PAN123, "token_credentials", "{not-json")
        assertNull(store.getPan123Credentials())
    }

    @Test
    fun lockedCiphertextIsPreservedAcrossRefreshWritesViaStore() = runBlocking {
        val file = File(temp.root, "locked-auth.json")
        val availableCipher = FakeCipher(available = true)
        val initial = PanCredentialStore(authStore(file, availableCipher))
        initial.saveAliyunCredentials(AliyunCredentials(accessToken = "aliyunLockedSecret"))
        initial.saveXunleiCredentials(XunleiCredentials(accessToken = "xunleiLockedSecret"))
        val before = Json.parseToJsonElement(file.readText()).jsonObject["pans"]!!.jsonObject
        val aliyunEncoded = before["ALIYUN"]!!.jsonPrimitive.content
        val xunleiEncoded = before["XUNLEI"]!!.jsonPrimitive.content
        assertTrue(aliyunEncoded.startsWith("enc:"))
        assertTrue(xunleiEncoded.startsWith("enc:"))

        val locked = PanCredentialStore(authStore(file, FakeCipher(available = false)))
        assertNull(locked.getAliyunCredentials())
        assertNull(locked.getXunleiCredentials())
        locked.saveTokenCredentials(PanId.PAN123, TokenCredentialInput("pan123SecretWhileLocked"))

        val after = Json.parseToJsonElement(file.readText()).jsonObject["pans"]!!.jsonObject
        assertEquals(aliyunEncoded, after["ALIYUN"]!!.jsonPrimitive.content)
        assertEquals(xunleiEncoded, after["XUNLEI"]!!.jsonPrimitive.content)
        assertTrue(after.containsKey("PAN123"))

        val unlocked = PanCredentialStore(authStore(file, availableCipher))
        assertEquals("aliyunLockedSecret", unlocked.getAliyunCredentials()?.accessToken)
        assertEquals("xunleiLockedSecret", unlocked.getXunleiCredentials()?.accessToken)
        assertEquals("pan123SecretWhileLocked", unlocked.getPan123Credentials()?.authorToken)
    }
}
