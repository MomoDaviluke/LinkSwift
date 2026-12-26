package com.linkswift.core.auth

import com.linkswift.core.model.PanId
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64

class IsolatedCookieStoreTest {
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

    private fun storeFile(): File = File(temp.root, "cookies.json")

    private fun newStore(clock: () -> Long = System::currentTimeMillis): IsolatedCookieStore =
        IsolatedCookieStore(storeFile(), SecretCodec(FakeCipher(), "cookies"), clock)

    private fun newStore(cipher: SecretCipher): IsolatedCookieStore =
        IsolatedCookieStore(storeFile(), SecretCodec(cipher, "cookies"))

    @Test
    fun importsRawCookiesEncryptsDiskAndSurvivesRestart() {
        val store = newStore()
        assertEquals(2, store.importRawCookieHeader(PanId.QUARK, ".quark.cn", "__puus=quarkSecretOne; __pus=quarkSecretTwo"))
        val disk = storeFile().readText()
        assertFalse(disk.contains("quarkSecretOne"))
        assertFalse(disk.contains("quarkSecretTwo"))
        assertFalse(disk.contains("__puus"))
        assertTrue(disk.contains("enc:"))

        val reopened = newStore()
        assertEquals("__puus=quarkSecretOne; __pus=quarkSecretTwo",
            reopened.cookieHeaderFor(PanId.QUARK, "https://drive-pc.quark.cn/".toHttpUrl()))
        assertTrue(reopened.hasAuthCookies(PanId.QUARK, "https://drive-pc.quark.cn/"))
        assertTrue(reopened.hasAuthCookies(PanId.QUARK, "https://pan.quark.cn/"))
        assertFalse(reopened.hasAuthCookies(PanId.BAIDU, "https://pan.baidu.com/"))
    }

    @Test
    fun panCookieJarIsStrictlyIsolatedBetweenPans() {
        val store = newStore()
        store.importRawCookieHeader(PanId.QUARK, "quark.cn", "__puus=quarkOnly")
        store.importRawCookieHeader(PanId.BAIDU, "baidu.com", "BDUSS=baiduOnly; STOKEN=baiduStoken")

        val quarkJar: CookieJar = PanCookieJar(PanId.QUARK, store)
        val baiduJar: CookieJar = PanCookieJar(PanId.BAIDU, store)
        val quarkUrl = "https://drive-pc.quark.cn/1/clouddrive/file/sort".toHttpUrl()
        val baiduUrl = "https://pan.baidu.com/rest/2.0/xpan/file".toHttpUrl()

        assertEquals(listOf("__puus"), quarkJar.loadForRequest(quarkUrl).map { it.name })
        assertTrue(quarkJar.loadForRequest(baiduUrl).isEmpty())
        assertEquals(setOf("BDUSS", "STOKEN"), baiduJar.loadForRequest(baiduUrl).map { it.name }.toSet())
        assertTrue(baiduJar.loadForRequest(quarkUrl).isEmpty())
    }

    @Test
    fun saveFromResponsePersistsAndClearPanDoesNotAffectOtherPan() {
        val store = newStore()
        val quarkJar = PanCookieJar(PanId.QUARK, store)
        val url = "https://pan.quark.cn/s/abc".toHttpUrl()
        val cookie = Cookie.Builder()
            .name("__puus")
            .value("responseSecret")
            .domain("quark.cn")
            .path("/")
            .secure()
            .httpOnly()
            .build()
        quarkJar.saveFromResponse(url, listOf(cookie))
        val loaded = quarkJar.loadForRequest("https://drive-pc.quark.cn/api".toHttpUrl())
        assertEquals(listOf("__puus"), loaded.map { it.name })
        assertTrue(loaded[0].httpOnly)
        assertFalse(storeFile().readText().contains("responseSecret"))

        store.importRawCookieHeader(PanId.BAIDU, "baidu.com", "BDUSS=keepBaidu")
        assertTrue(store.clearPan(PanId.QUARK))
        assertTrue(store.allCookies(PanId.QUARK).isEmpty())
        assertEquals(1, store.allCookies(PanId.BAIDU).size)
    }

    @Test
    fun filtersExpiredCookiesAndPathOrSecureMismatches() {
        var now = 1_000_000L
        val store = newStore { now }
        store.saveCookies(
            PanId.QUARK,
            listOf(
                StoredCookie(PanId.QUARK, "soon", "v", "quark.cn", "/api", expiresAtEpochMs = 1_500_000L, secure = true),
                StoredCookie(PanId.QUARK, "session", "v", "quark.cn", "/api", expiresAtEpochMs = null, secure = true),
                StoredCookie(PanId.QUARK, "wrongPath", "v", "quark.cn", "/other", expiresAtEpochMs = null, secure = true)
            )
        )
        now = 2_000_000L
        val loaded = store.cookiesFor(PanId.QUARK, "https://drive-pc.quark.cn/api/file".toHttpUrl())
        assertEquals(listOf("session"), loaded.map { it.name })
        assertTrue(store.cookiesFor(PanId.QUARK, "http://drive-pc.quark.cn/api/file".toHttpUrl()).isEmpty())
        assertEquals(2, store.allCookies(PanId.QUARK).size)
        assertEquals(3, store.allCookies(PanId.QUARK, includeExpired = true).size)
    }

    @Test
    fun requestWithPanCookieJarAttachesOnlyOwnCookies() {
        val store = newStore()
        store.importRawCookieHeader(PanId.QUARK, "quark.cn", "__puus=attachedSecret")
        store.importRawCookieHeader(PanId.QUARK, "pan.quark.cn", "__pus=pathScoped")
        val jar = PanCookieJar(PanId.QUARK, store)
        val request = Request.Builder()
            .url("https://drive-pc.quark.cn/test")
            .header("Cookie", store.cookieHeaderFor(PanId.QUARK, "https://drive-pc.quark.cn/test".toHttpUrl()))
            .post("{}".toRequestBody("application/json".toMediaType()))
            .build()
        val header = request.header("Cookie").orEmpty()
        assertTrue(header.contains("__puus=attachedSecret"))
        assertFalse(header.contains("baidu"))
        assertTrue(jar.loadForRequest("https://drive-pc.quark.cn/test".toHttpUrl()).isNotEmpty())
    }

    @Test
    fun clearingAllCookiesWritesEmptyEncryptedEnvelope() {
        val store = newStore()
        store.importRawCookieHeader(PanId.QUARK, "quark.cn", "__puus=value")
        assertTrue(store.clearAll())
        assertTrue(store.allCookies(PanId.QUARK).isEmpty())
        assertTrue(newStore().allCookies(PanId.QUARK).isEmpty())
    }

    @Test
    fun lockedPartitionsSurviveOtherPanWritesAndRestoreAfterUnlock() {
        val available = FakeCipher(available = true)
        val locked = FakeCipher(available = false)
        val initial = newStore(available)
        initial.importRawCookieHeader(PanId.QUARK, "quark.cn", "__puus=quarkLockedCookie")
        initial.importRawCookieHeader(PanId.BAIDU, "baidu.com", "BDUSS=baiduLockedCookie; STOKEN=baiduLockedStoken")
        val before = Json.parseToJsonElement(storeFile().readText()).jsonObject["partitions"]!!.jsonObject
        val quarkEncoded = before["QUARK"]!!.jsonPrimitive.content
        val baiduEncoded = before["BAIDU"]!!.jsonPrimitive.content
        assertTrue(quarkEncoded.startsWith("enc:"))
        assertTrue(baiduEncoded.startsWith("enc:"))

        val lockedStore = newStore(locked)
        assertTrue(lockedStore.allCookies(PanId.QUARK).isEmpty())
        assertTrue(lockedStore.allCookies(PanId.BAIDU).isEmpty())
        assertEquals(1, lockedStore.importRawCookieHeader(PanId.UC, "uc.cn", "__puus=ucCookieWhileLocked"))

        val afterWrite = Json.parseToJsonElement(storeFile().readText()).jsonObject["partitions"]!!.jsonObject
        assertEquals(quarkEncoded, afterWrite["QUARK"]!!.jsonPrimitive.content)
        assertEquals(baiduEncoded, afterWrite["BAIDU"]!!.jsonPrimitive.content)
        assertTrue(afterWrite["UC"]!!.jsonPrimitive.content.startsWith("plain:"))

        val unlocked = newStore(available)
        assertEquals("__puus=quarkLockedCookie", unlocked.cookieHeaderFor(PanId.QUARK, "https://drive-pc.quark.cn/"))
        assertEquals("BDUSS=baiduLockedCookie; STOKEN=baiduLockedStoken", unlocked.cookieHeaderFor(PanId.BAIDU, "https://pan.baidu.com/"))
        assertEquals("__puus=ucCookieWhileLocked", unlocked.cookieHeaderFor(PanId.UC, "https://drive.uc.cn/"))

        val lockedAgain = newStore(locked)
        assertTrue(lockedAgain.clearPan(PanId.BAIDU))
        val afterClear = Json.parseToJsonElement(storeFile().readText()).jsonObject["partitions"]!!.jsonObject
        assertFalse(afterClear.containsKey("BAIDU"))
        assertTrue(afterClear.containsKey("QUARK"))
        val finalStore = newStore(available)
        assertTrue(finalStore.cookieHeaderFor(PanId.BAIDU, "https://pan.baidu.com/").isEmpty())
        assertTrue(finalStore.cookieHeaderFor(PanId.QUARK, "https://drive-pc.quark.cn/").contains("quarkLockedCookie"))
    }

    @Test
    fun hasAuthCookiesMatchesCookieNamesCaseInsensitively() {
        val store = newStore()
        store.importRawCookieHeader(PanId.MCLOUD, "139.com", "Authorization=mcloudMixedCaseSecret")
        assertTrue(store.hasAuthCookies(PanId.MCLOUD, "https://yun.139.com/"))
        assertTrue(store.hasAuthCookies(PanId.MCLOUD))
        assertEquals(
            "Authorization=mcloudMixedCaseSecret",
            store.cookieHeaderFor(PanId.MCLOUD, "https://yun.139.com/")
        )
        store.clearPan(PanId.MCLOUD)
        store.importRawCookieHeader(PanId.MCLOUD, "139.com", "ORCHES-C-TOKEN=otherTokenValue")
        assertFalse(store.hasAuthCookies(PanId.MCLOUD, "https://yun.139.com/"))
    }
}
