package com.linkswift.app.auth

import com.linkswift.core.auth.IsolatedCookieStore
import com.linkswift.core.auth.SecretCipher
import com.linkswift.core.auth.SecretCodec
import com.linkswift.core.model.PanId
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

class PanAuthCookieCaptureTest {
    @get:Rule
    val temp = TemporaryFolder()

    private class FakeCipher : SecretCipher {
        override val isAvailable: Boolean = true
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

    private fun newStore(): IsolatedCookieStore =
        IsolatedCookieStore(storeFile(), SecretCodec(FakeCipher(), "cookies"))

    @Test
    fun specsExposeLoginUrlsUasCookieDomainsAndRequiredCookies() {
        assertEquals(
            listOf(PanId.QUARK, PanId.BAIDU, PanId.UC, PanId.TCLOUD, PanId.MCLOUD),
            PanAuthSpecs.supportedPanIds
        )
        assertTrue(PanAuthSpecs.isSupported(PanId.QUARK))
        assertTrue(PanAuthSpecs.isSupported(PanId.BAIDU))
        assertTrue(PanAuthSpecs.isSupported(PanId.UC))
        assertTrue(PanAuthSpecs.isSupported(PanId.TCLOUD))
        assertTrue(PanAuthSpecs.isSupported(PanId.MCLOUD))
        assertFalse(PanAuthSpecs.isSupported(PanId.ALIYUN))
        assertFalse(PanAuthSpecs.isSupported(PanId.LANZOU))
        assertFalse(PanAuthSpecs.isSupported(PanId.WEBDAV))
        assertNull(PanAuthSpecs.forPan(PanId.WEBDAV))
        assertThrows(IllegalArgumentException::class.java) {
            PanAuthSpecs.requireSpec(PanId.WEBDAV)
        }

        val quark = PanAuthSpecs.QUARK
        assertEquals("https://pan.quark.cn/", quark.loginUrl)
        assertEquals("quark.cn", quark.cookieDomain)
        assertEquals(listOf("__puus"), quark.requiredCookieNames)
        assertTrue(quark.desktopUserAgent.contains("QuarkPC"))
        assertTrue(quark.mobileUserAgent.contains("Android"))
        assertEquals(quark.desktopUserAgent, quark.userAgent(useDesktop = true))
        assertEquals(quark.mobileUserAgent, quark.userAgent(useDesktop = false))

        val baidu = PanAuthSpecs.BAIDU
        assertEquals("https://pan.baidu.com/", baidu.loginUrl)
        assertEquals("baidu.com", baidu.cookieDomain)
        assertEquals(listOf("BDUSS", "STOKEN"), baidu.requiredCookieNames)
        assertTrue(baidu.desktopUserAgent.contains("Chrome/"))
        assertTrue(baidu.mobileUserAgent.contains("Android"))
        assertFalse(baidu.desktopUserAgent == quark.desktopUserAgent)
        assertEquals("quark.cn", PanAuthSpecs.cookieDomainFor(PanId.QUARK))
        assertEquals("https://pan.baidu.com/", PanAuthSpecs.loginUrlFor(PanId.BAIDU))
        assertNull(PanAuthSpecs.loginUrlFor(PanId.DIRECT))
    }

    @Test
    fun newCookiePansEnforceRequiredCookiesAndPartitionedImport() {
        val uc = PanAuthSpecs.UC
        assertEquals("https://drive.uc.cn/", uc.loginUrl)
        assertEquals("uc.cn", uc.cookieDomain)
        assertEquals(listOf("__puus"), uc.requiredCookieNames)
        assertTrue(uc.desktopUserAgent.contains("uc-cloud-drive"))
        assertTrue(uc.hasCompleteLoginCookie("__puus=ucTestPuus; __pus=ucPusSecret"))
        assertFalse(uc.hasCompleteLoginCookie("__pus=ucPusSecret"))
        assertTrue(PanAuthCookieRules.isTargetCookieUrl(uc, "https://pc-api.uc.cn/"))
        assertFalse(PanAuthCookieRules.isTargetCookieUrl(uc, "https://uc.cn.evil.example/"))

        val tcloud = PanAuthSpecs.TCLOUD
        assertEquals("https://cloud.189.cn/web/login.html", tcloud.loginUrl)
        assertEquals("189.cn", tcloud.cookieDomain)
        assertEquals(listOf("COOKIE_LOGIN_USER", "SSON"), tcloud.requiredCookieNames)
        assertTrue(tcloud.hasCompleteLoginCookie("COOKIE_LOGIN_USER=onlyUser"))
        assertFalse(tcloud.hasCompleteLoginCookie("OTHER=onlyOtherCookie"))
        assertTrue(tcloud.hasCompleteLoginCookie("COOKIE_LOGIN_USER=user; SSON=sso"))
        assertEquals(
            setOf("SSON"),
            PanAuthCookieRules.missingRequiredCookies(tcloud, "COOKIE_LOGIN_USER=user")
        )
        assertTrue(PanAuthCookieRules.isTargetCookieUrl(tcloud, "https://api.cloud.189.cn/"))
        assertFalse(PanAuthCookieRules.isTargetCookieUrl(tcloud, "https://189.cn.evil.example/"))

        val mcloud = PanAuthSpecs.MCLOUD
        assertEquals("https://yun.139.com/", mcloud.loginUrl)
        assertEquals("139.com", mcloud.cookieDomain)
        assertEquals(listOf("authorization"), mcloud.requiredCookieNames)
        assertFalse(mcloud.hasCompleteLoginCookie("ORCHES-C-TOKEN=other"))
        assertTrue(mcloud.hasCompleteLoginCookie("authorization=mcloudAuthToken"))
        assertTrue(PanAuthCookieRules.isTargetCookieUrl(mcloud, "https://personal-kd-njs.yun.139.com/"))
        assertFalse(PanAuthCookieRules.isTargetCookieUrl(mcloud, "https://139.com.evil.example/"))

        val store = newStore()
        assertTrue(tcloud.hasCompleteLoginCookie("COOKIE_LOGIN_USER=partial"))
        val nonLoginTcloud = PanAuthCookieCapture.importIntoStore(
            store,
            tcloud,
            listOf("OTHER_COOKIE=partial"),
            requireLoginCookie = true
        )
        assertEquals(0, nonLoginTcloud.importedCount)
        assertTrue(store.allCookies(PanId.TCLOUD).isEmpty())

        val ucResult = PanAuthCookieCapture.importIntoStore(
            store,
            uc,
            listOf("__puus=ucTestPuus; __pus=ucPusSecret"),
            requireLoginCookie = true
        )
        val tcloudResult = PanAuthCookieCapture.importIntoStore(
            store,
            tcloud,
            listOf("COOKIE_LOGIN_USER=tcloudUserSecret; SSON=tcloudSsoSecret"),
            requireLoginCookie = true
        )
        val mcloudResult = PanAuthCookieCapture.importIntoStore(
            store,
            mcloud,
            listOf("authorization=mcloudAuthSecret; ORCHES-C-TOKEN=otherCookieValue"),
            requireLoginCookie = true
        )
        assertTrue(ucResult.success)
        assertTrue(tcloudResult.success)
        assertTrue(mcloudResult.success)
        assertEquals(setOf("__puus"), ucResult.detectedLoginCookies)
        assertEquals(setOf("COOKIE_LOGIN_USER", "SSON"), tcloudResult.detectedLoginCookies)
        assertEquals(setOf("authorization"), mcloudResult.detectedLoginCookies)

        val disk = storeFile().readText()
        for (secret in listOf(
            "ucTestPuus",
            "ucPusSecret",
            "tcloudUserSecret",
            "tcloudSsoSecret",
            "mcloudAuthSecret",
            "otherCookieValue"
        )) {
            assertFalse("disk must not contain $secret", disk.contains(secret))
        }
        assertTrue(disk.contains("enc:"))
        assertTrue(store.hasAuthCookies(PanId.UC))
        assertTrue(store.hasAuthCookies(PanId.TCLOUD))
        assertTrue(store.hasAuthCookies(PanId.MCLOUD))
        assertTrue(store.allCookies(PanId.QUARK).isEmpty())
        assertTrue(store.allCookies(PanId.BAIDU).isEmpty())
        assertTrue(
            store.cookieHeaderFor(PanId.UC, "https://drive.uc.cn/").contains("__puus=ucTestPuus")
        )
        assertTrue(
            store.cookieHeaderFor(PanId.TCLOUD, "https://cloud.189.cn/").contains("SSON=tcloudSsoSecret")
        )
        assertTrue(
            store.cookieHeaderFor(PanId.MCLOUD, "https://yun.139.com/").contains("authorization=mcloudAuthSecret")
        )
    }

    @Test
    fun tcloudAnyCookieModeAndUpdatedCookieUrlsAreEnforced() {
        val tcloud = PanAuthSpecs.TCLOUD
        assertEquals(CookieMatchMode.ANY, tcloud.cookieMatchMode)
        assertTrue(tcloud.cookieUrls.contains("https://e.189.cn/"))
        assertTrue(tcloud.cookieUrls.contains("https://open.e.189.cn/"))
        assertTrue(tcloud.hasCompleteLoginCookie("COOKIE_LOGIN_USER=onlyUser"))
        assertTrue(tcloud.hasCompleteLoginCookie("SSON=onlySso"))
        assertFalse(tcloud.hasCompleteLoginCookie("OTHER=onlyOtherCookie"))
        assertFalse(tcloud.hasCompleteLoginCookie(null))
        assertTrue(PanAuthCookieRules.isLoginSatisfied(tcloud, "COOKIE_LOGIN_USER=onlyUser"))
        assertTrue(PanAuthCookieRules.isLoginSatisfied(tcloud, "SSON=onlySso"))
        assertFalse(PanAuthCookieRules.isLoginSatisfied(tcloud, "COOKIE_LOGIN_USER=; SSON="))
        assertFalse(PanAuthCookieRules.isLoginSatisfied(tcloud, "OTHER=onlyOtherCookie"))

        assertEquals(CookieMatchMode.ALL, PanAuthSpecs.BAIDU.cookieMatchMode)
        assertFalse(PanAuthCookieRules.isLoginSatisfied(PanAuthSpecs.BAIDU, "BDUSS=onlyBduss"))
        assertTrue(PanAuthCookieRules.isLoginSatisfied(PanAuthSpecs.BAIDU, "BDUSS=bduss; STOKEN=stoken"))

        val urls = PanAuthCookieRules.collectCookieUrls(tcloud)
        assertTrue(urls.contains("https://e.189.cn/"))
        assertTrue(urls.contains("https://open.e.189.cn/"))

        val store = newStore()
        val userOnly = PanAuthCookieCapture.importIntoStore(
            store,
            tcloud,
            listOf("COOKIE_LOGIN_USER=userOnlySecret"),
            requireLoginCookie = true
        )
        assertTrue(userOnly.success)
        assertTrue(store.hasAuthCookies(PanId.TCLOUD))
        store.clearPan(PanId.TCLOUD)
        val ssoOnly = PanAuthCookieCapture.importIntoStore(
            store,
            tcloud,
            listOf("SSON=ssoOnlySecret"),
            requireLoginCookie = true
        )
        assertTrue(ssoOnly.success)
        assertTrue(store.hasAuthCookies(PanId.TCLOUD))
        store.clearPan(PanId.TCLOUD)
        val none = PanAuthCookieCapture.importIntoStore(
            store,
            tcloud,
            listOf("OTHER=none"),
            requireLoginCookie = true
        )
        assertFalse(none.success)
        assertEquals(0, none.importedCount)
    }

    @Test
    fun cookieNameMatchingIsCaseInsensitiveForMcloudAuthorization() {
        val mcloud = PanAuthSpecs.MCLOUD
        assertTrue(mcloud.hasCompleteLoginCookie("Authorization=mcloudUpperToken"))
        assertEquals(
            setOf("authorization"),
            PanAuthCookieRules.matchedLoginCookies(mcloud, "Authorization=mcloudUpperToken")
        )
        val store = newStore()
        val result = PanAuthCookieCapture.importIntoStore(
            store,
            mcloud,
            listOf("Authorization=mcloudMixedCaseSecret"),
            requireLoginCookie = true
        )
        assertTrue(result.success)
        assertEquals(setOf("authorization"), result.detectedLoginCookies)
        assertTrue(store.hasAuthCookies(PanId.MCLOUD))
        assertTrue(
            store.cookieHeaderFor(PanId.MCLOUD, "https://yun.139.com/")
                .contains("Authorization=mcloudMixedCaseSecret")
        )
    }

    @Test
    fun parsesAndMergesCookieHeadersSafely() {
        val parsed = PanAuthCookieRules.parseCookieHeader(
            " __puus=abc ; __pus=def; malformed; =nope; \$Path=/; bad\u0001=1; ok=1"
        )
        assertEquals(listOf("__puus", "__pus", "ok"), parsed.keys.toList())
        assertEquals("abc", parsed["__puus"])
        assertEquals("def", parsed["__pus"])

        val withEquals = PanAuthCookieRules.parseCookieHeader("token=a=b=c; dup=1; dup=2")
        assertEquals("a=b=c", withEquals["token"])
        assertEquals("2", withEquals["dup"])

        val merged = PanAuthCookieRules.mergeCookieHeaders(
            listOf("a=1; b=2", null, "", "b=3; c=4", "bad\u0000=1")
        )
        assertEquals("a=1; b=3; c=4", merged)
        assertEquals("a=1; b=2", PanAuthCookieCapture.mergeCookieHeaders("a=1", "b=2"))
        assertEquals(emptyMap<String, String>(), PanAuthCookieCapture.parseCookieHeader(null))

        val oversized = "a=" + "x".repeat(PanAuthCookieRules.MAX_COOKIE_HEADER_LENGTH + 1)
        assertTrue(PanAuthCookieRules.parseCookieHeader(oversized).isEmpty())
        assertNull(PanAuthCookieRules.normalizeCookieHeader(";;; malformed; =x"))
        assertEquals("ok=1", PanAuthCookieRules.normalizeCookieHeader("bad\u0002=2; ok=1"))
    }

    @Test
    fun detectsLoginCookiesPerPanRules() {
        val quark = PanAuthSpecs.QUARK
        val quarkHeader = "__puus=quarkPuusSecret; __pus=quarkPus"
        assertEquals(setOf("__puus"), PanAuthCookieRules.matchedLoginCookies(quark, quarkHeader))
        assertTrue(PanAuthCookieRules.hasLoginCookie(quark, quarkHeader))
        assertTrue(PanAuthCookieRules.hasAllRequiredCookies(quark, quarkHeader))
        assertTrue(PanAuthCookieRules.missingRequiredCookies(quark, quarkHeader).isEmpty())

        assertFalse(PanAuthCookieRules.hasLoginCookie(quark, "__pus=quarkPus"))
        assertFalse(PanAuthCookieRules.hasLoginCookie(quark, "__puus=   ; __pus=x"))
        assertFalse(PanAuthCookieRules.hasLoginCookie(quark, null))
        assertEquals(setOf("__puus"), PanAuthCookieRules.missingRequiredCookies(quark, "__pus=x"))

        val baidu = PanAuthSpecs.BAIDU
        val bdussOnly = "BDUSS=baiduBduss"
        assertEquals(setOf("BDUSS"), PanAuthCookieRules.matchedLoginCookies(baidu, bdussOnly))
        assertTrue(PanAuthCookieRules.hasLoginCookie(baidu, bdussOnly))
        assertFalse(PanAuthCookieRules.hasAllRequiredCookies(baidu, bdussOnly))
        assertEquals(setOf("STOKEN"), PanAuthCookieRules.missingRequiredCookies(baidu, bdussOnly))

        val both = "BDUSS=baiduBduss; STOKEN=baiduStoken"
        assertTrue(PanAuthCookieRules.hasAllRequiredCookies(baidu, both))
        assertEquals(setOf("BDUSS", "STOKEN"), PanAuthCookieRules.matchedLoginCookies(baidu, both))
        assertFalse(PanAuthCookieRules.hasLoginCookie(baidu, "BAIDUID=only"))
    }

    @Test
    fun multiRequiredCookiesGateAutoImportUntilAllPresent() {
        val baidu = PanAuthSpecs.BAIDU
        val partial = "BDUSS=baiduBdussOnly; BAIDUID=baiduUidOnly"
        assertTrue(PanAuthCookieRules.hasLoginCookie(baidu, partial))
        assertFalse(baidu.hasCompleteLoginCookie(partial))
        assertFalse(PanAuthCookieCapture.isLoginComplete(baidu, partial))
        assertEquals(setOf("STOKEN"), PanAuthCookieRules.missingRequiredCookies(baidu, partial))

        val store = newStore()
        // Mirrors PanAuthScreen's auto-import gate: partial required cookies must not import.
        if (baidu.hasCompleteLoginCookie(partial)) {
            PanAuthCookieCapture.importIntoStore(store, baidu, listOf(partial), requireLoginCookie = true)
        }
        assertTrue(store.allCookies(PanId.BAIDU).isEmpty())

        val full = "BDUSS=baiduBduss; STOKEN=baiduStoken; BAIDUID=baiduUid"
        assertTrue(baidu.hasCompleteLoginCookie(full))
        assertTrue(PanAuthCookieCapture.isLoginComplete(baidu, full))
        assertTrue(PanAuthCookieRules.missingRequiredCookies(baidu, full).isEmpty())
        if (baidu.hasCompleteLoginCookie(full)) {
            val result = PanAuthCookieCapture.importIntoStore(
                store, baidu, listOf(full), requireLoginCookie = true
            )
            assertTrue(result.success)
            assertTrue(result.loginCookieDetected)
            assertEquals(setOf("BDUSS", "STOKEN"), result.detectedLoginCookies)
        }
        assertEquals(
            setOf("BDUSS", "STOKEN", "BAIDUID"),
            store.allCookies(PanId.BAIDU).map { it.name }.toSet()
        )

        assertTrue(PanAuthSpecs.QUARK.hasCompleteLoginCookie("__puus=quarkCompletePuus"))
        assertFalse(PanAuthSpecs.QUARK.hasCompleteLoginCookie("__pus=quarkOnlyPus"))
    }

    @Test
    fun targetCookieUrlsOnlyCapturePanDomains() {
        val quark = PanAuthSpecs.QUARK
        assertTrue(PanAuthCookieRules.isTargetCookieUrl(quark, "https://pan.quark.cn/s/abc"))
        assertTrue(PanAuthCookieRules.isTargetCookieUrl(quark, "https://drive-pc.quark.cn/"))
        assertTrue(PanAuthCookieRules.isTargetCookieUrl(quark, "https://quark.cn/"))
        assertTrue(PanAuthCookieRules.isTargetCookieUrl(PanAuthSpecs.BAIDU, "https://passport.baidu.com/"))
        assertFalse(PanAuthCookieRules.isTargetCookieUrl(quark, "https://pan.baidu.com/"))
        assertFalse(PanAuthCookieRules.isTargetCookieUrl(quark, "https://quark.cn.evil.example/"))
        assertFalse(PanAuthCookieRules.isTargetCookieUrl(quark, "https://user:pw@pan.quark.cn/"))
        assertFalse(PanAuthCookieRules.isTargetCookieUrl(quark, "javascript:alert(1)"))
        assertFalse(PanAuthCookieRules.isTargetCookieUrl(quark, "https://pan.quark.cn/\u0000"))
        assertFalse(PanAuthCookieRules.isTargetCookieUrl(quark, null))

        val urls = PanAuthCookieRules.collectCookieUrls(quark, "https://drive-pc.quark.cn/some/path")
        assertTrue(urls.contains("https://pan.quark.cn/"))
        assertTrue(urls.contains("https://drive-pc.quark.cn/some/path"))
        assertEquals(urls.size, urls.distinct().size)

        val excluded = PanAuthCookieRules.collectCookieUrls(quark, "https://evil.example.com/capture")
        assertFalse(excluded.contains("https://evil.example.com/capture"))

        val requested = mutableListOf<String>()
        val cookiesByUrl = mapOf(
            "https://pan.quark.cn/" to "__puus=panPuus; __pus=panPus",
            "https://drive-pc.quark.cn/" to "__puus=drivePuus",
            "https://quark.cn/" to "extra=1"
        )
        val merged = PanAuthCookieCapture.readCapturedCookies(
            spec = quark,
            urls = listOf(
                "https://pan.quark.cn/",
                "https://drive-pc.quark.cn/",
                "https://quark.cn/",
                "https://evil.example.com/"
            ),
            getCookie = { url ->
                requested.add(url)
                cookiesByUrl[url]
            }
        )
        assertFalse(requested.contains("https://evil.example.com/"))
        assertTrue(merged.isNotEmpty())
        assertTrue(merged.contains("__puus=drivePuus"))
        assertTrue(merged.contains("__pus=panPus"))
        assertTrue(merged.contains("extra=1"))
    }

    @Test
    fun importsCapturedHeaderIntoIsolatedPanPartitionOnly() {
        val store = newStore()
        val quarkResult = PanAuthCookieCapture.importIntoStore(
            store = store,
            spec = PanAuthSpecs.QUARK,
            rawHeaders = listOf(
                "__puus=quarkPuusSecret; __pus=quarkPusSecret",
                "_ga=analyticsValue"
            ),
            requireLoginCookie = true
        )
        assertTrue(quarkResult.success)
        assertEquals(3, quarkResult.importedCount)
        assertTrue(quarkResult.loginCookieDetected)
        assertEquals(setOf("__puus"), quarkResult.detectedLoginCookies)

        val disk = storeFile().readText()
        assertFalse(disk.contains("quarkPuusSecret"))
        assertFalse(disk.contains("quarkPusSecret"))
        assertFalse(disk.contains("__puus"))
        assertTrue(disk.contains("enc:"))

        val quarkCookies = store.allCookies(PanId.QUARK)
        assertEquals(setOf("__puus", "__pus", "_ga"), quarkCookies.map { it.name }.toSet())
        assertTrue(store.allCookies(PanId.BAIDU).isEmpty())
        assertTrue(
            store.cookieHeaderFor(PanId.QUARK, "https://pan.quark.cn/").contains("__puus=quarkPuusSecret")
        )

        val baiduResult = PanAuthCookieCapture.importIntoStore(
            store = store,
            spec = PanAuthSpecs.BAIDU,
            rawHeaders = listOf("BDUSS=baiduBdussValue; STOKEN=baiduStokenValue; BAIDUID=baiduUid"),
            requireLoginCookie = true
        )
        assertTrue(baiduResult.success)
        assertEquals(3, baiduResult.importedCount)
        assertEquals(setOf("BDUSS", "STOKEN"), baiduResult.detectedLoginCookies)
        assertEquals(
            setOf("BDUSS", "STOKEN", "BAIDUID"),
            store.allCookies(PanId.BAIDU).map { it.name }.toSet()
        )
        assertTrue(
            store.cookieHeaderFor(PanId.BAIDU, "https://pan.baidu.com/").contains("BDUSS=baiduBdussValue")
        )
        assertEquals(
            setOf("__puus", "__pus", "_ga"),
            store.allCookies(PanId.QUARK).map { it.name }.toSet()
        )

        val reopened = newStore()
        assertTrue(reopened.hasAuthCookies(PanId.QUARK))
        assertTrue(reopened.hasAuthCookies(PanId.BAIDU))
    }

    @Test
    fun rejectsEmptyInvalidMalformedAndNonLoginHeaders() {
        val store = newStore()

        val emptyResult = PanAuthCookieCapture.importIntoStore(
            store, PanAuthSpecs.QUARK, listOf(null, "", "   "), requireLoginCookie = true
        )
        assertEquals(0, emptyResult.importedCount)
        assertFalse(emptyResult.loginCookieDetected)
        assertFalse(emptyResult.success)

        val invalidResult = PanAuthCookieCapture.importIntoStore(
            store,
            PanAuthSpecs.QUARK,
            listOf(";;;", "=bad; =", "bad\u0000=1; =2", "malformed"),
            requireLoginCookie = false
        )
        assertEquals(0, invalidResult.importedCount)
        assertTrue(store.allCookies(PanId.QUARK).isEmpty())

        val nonLoginRequired = PanAuthCookieCapture.importIntoStore(
            store,
            PanAuthSpecs.QUARK,
            listOf("__pus=onlyPusValue"),
            requireLoginCookie = true
        )
        assertEquals(0, nonLoginRequired.importedCount)
        assertFalse(nonLoginRequired.loginCookieDetected)
        assertTrue(store.allCookies(PanId.QUARK).isEmpty())

        val nonLoginOptional = PanAuthCookieCapture.importIntoStore(
            store,
            PanAuthSpecs.QUARK,
            listOf("__pus=onlyPusValue"),
            requireLoginCookie = false
        )
        assertEquals(1, nonLoginOptional.importedCount)
        assertFalse(nonLoginOptional.loginCookieDetected)
        assertEquals(setOf("__pus"), store.allCookies(PanId.QUARK).map { it.name }.toSet())

        val oversized = "__puus=" + "x".repeat(PanAuthCookieRules.MAX_COOKIE_HEADER_LENGTH + 10)
        val oversizedResult = PanAuthCookieCapture.importIntoStore(
            newStore(), PanAuthSpecs.QUARK, listOf(oversized), requireLoginCookie = true
        )
        assertEquals(0, oversizedResult.importedCount)
        assertFalse(oversizedResult.loginCookieDetected)

        val mergedHeaders = PanAuthCookieCapture.importIntoStore(
            store = newStore(),
            spec = PanAuthSpecs.QUARK,
            rawHeaders = listOf("__puus=splitPuus", "__pus=splitPus"),
            requireLoginCookie = true
        )
        assertNotNull(mergedHeaders)
        assertEquals(2, mergedHeaders.importedCount)
        assertTrue(mergedHeaders.loginCookieDetected)
    }
}
