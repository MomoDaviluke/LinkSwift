package com.linkswift.core.driver

import com.linkswift.core.model.AuthKind
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.PanId
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class LanzouDriverTest {
    private lateinit var server: MockWebServer
    private lateinit var evilServer: MockWebServer
    private lateinit var evilOrigin: String
    private lateinit var client: OkHttpClient
    private lateinit var driver: LanzouDriver
    private lateinit var mode: AtomicReference<String>
    private val shareReferers = Collections.synchronizedList(mutableListOf<String?>())
    private val shareUAs = Collections.synchronizedList(mutableListOf<String?>())
    private val shareAcceptLanguages = Collections.synchronizedList(mutableListOf<String?>())
    private val iframeUrls = Collections.synchronizedList(mutableListOf<String>())
    private val iframeReferers = Collections.synchronizedList(mutableListOf<String?>())
    private val ajaxBodies = Collections.synchronizedList(mutableListOf<String>())
    private val ajaxReferers = Collections.synchronizedList(mutableListOf<String?>())
    private val ajaxOrigins = Collections.synchronizedList(mutableListOf<String?>())
    private val ajaxRequestedWiths = Collections.synchronizedList(mutableListOf<String?>())
    private val ajaxContentTypes = Collections.synchronizedList(mutableListOf<String?>())
    private val intermediateReferers = Collections.synchronizedList(mutableListOf<String?>())
    private val intermediateUAs = Collections.synchronizedList(mutableListOf<String?>())
    private val intermediateAcceptLanguages = Collections.synchronizedList(mutableListOf<String?>())

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        evilServer = MockWebServer()
        evilServer.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()
        mode = AtomicReference("normal")
        val host = server.url("/").host
        // MockWebServer may choose localhost or a loopback IP depending on the OS.
        val otherHost = if (host == "localhost") "127.0.0.1" else "localhost"
        evilOrigin = "http://$otherHost:${evilServer.port}"
        driver = LanzouDriver(
            LanzouDriverOptions(
                httpClient = client,
                allowCleartextTestHosts = true,
                allowedShareHostSuffixes = listOf(host)
            )
        )
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                val method = request.method.orEmpty()
                return when {
                    method == "GET" && path == "/iShareTest" -> {
                        shareReferers.add(request.getHeader("Referer"))
                        shareUAs.add(request.getHeader("User-Agent"))
                        shareAcceptLanguages.add(request.getHeader("Accept-Language"))
                        when (mode.get()) {
                            "sameHostRedirect" -> MockResponse().setResponseCode(302)
                                .setHeader("Location", "/iShareReal")
                            "redirectExternal" -> MockResponse().setResponseCode(302)
                                .setHeader("Location", "$evilOrigin/steal")
                            "redirectExternalHttps" -> MockResponse().setResponseCode(302)
                                .setHeader("Location", "https://evil.example.com/steal")
                            "429" -> MockResponse().setResponseCode(429)
                            "expired" -> htmlResponse("<html><body><div>文件取消分享了</div></body></html>")
                            "waf" -> htmlResponse(
                                "<html><body><script>var arg1='ABCDEF0123456789ABCDEF0123456789';</script></body></html>"
                            )
                            "folder" -> htmlResponse(
                                "<html><body><script>\$.post('/filemoreajax.php', { file: 1 });</script></body></html>"
                            )
                            "password", "wrongPwd" -> htmlResponse(passwordShareHtml())
                            "unrecognized" -> htmlResponse("<html><body><p>hello</p></body></html>")
                            else -> htmlResponse(publicShareHtml())
                        }
                    }
                    method == "GET" && path == "/iShareReal" -> htmlResponse(publicShareHtml())
                    method == "GET" && path == "/fn" -> {
                        iframeUrls.add(request.requestUrl.toString())
                        iframeReferers.add(request.getHeader("Referer"))
                        htmlResponse(iframeHtml())
                    }
                    method == "POST" && path == "/ajaxm.php" -> {
                        val body = request.body.readUtf8()
                        ajaxBodies.add(body)
                        ajaxReferers.add(request.getHeader("Referer"))
                        ajaxOrigins.add(request.getHeader("Origin"))
                        ajaxRequestedWiths.add(request.getHeader("X-Requested-With"))
                        ajaxContentTypes.add(request.getHeader("Content-Type"))
                        val fileName = if (mode.get() == "password" || mode.get() == "wrongPwd") {
                            "加密文件.zip"
                        } else {
                            "测试文件.zip"
                        }
                        when {
                            mode.get() == "ajaxRate" -> jsonResponse(
                                """{"zt":0,"inf":"操作过于频繁，请稍后再试"}"""
                            )
                            mode.get() == "wrongPwd" && body.contains("p=0000") -> jsonResponse(
                                """{"zt":0,"inf":"密码不正确"}"""
                            )
                            else -> jsonResponse(
                                """{"zt":1,"dom":"${domBaseForMode()}","url":"abc123.zip","inf":"$fileName"}"""
                            )
                        }
                    }
                    method == "GET" && path == "/file/abc123.zip" -> {
                        intermediateReferers.add(request.getHeader("Referer"))
                        intermediateUAs.add(request.getHeader("User-Agent"))
                        intermediateAcceptLanguages.add(request.getHeader("Accept-Language"))
                        when (mode.get()) {
                            "badRedirect" -> MockResponse().setResponseCode(302)
                                .setHeader("Location", "ftp://bad.example.com/x")
                            "noRedirect200" -> MockResponse().setResponseCode(200).setBody("")
                            else -> MockResponse().setResponseCode(302)
                                .setHeader("Location", server.url("/cdn/final.zip").toString())
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
    }

    private fun htmlResponse(body: String): MockResponse =
        MockResponse().setResponseCode(200)
            .setHeader("Content-Type", "text/html; charset=utf-8")
            .setBody(body)

    private fun jsonResponse(body: String): MockResponse =
        MockResponse().setResponseCode(200)
            .setHeader("Content-Type", "application/json")
            .setBody(body)

    private fun domBaseForMode(): String = when (mode.get()) {
        "maliciousDom" -> "$evilOrigin"
        "maliciousDomMetadata" -> "https://169.254.169.254"
        "maliciousDomPrivate" -> "https://10.0.0.5"
        else -> server.url("/").toString().trimEnd('/')
    }

    private fun publicShareHtml(): String = """
        <!DOCTYPE html>
        <html><head><title>测试文件.zip - 蓝奏云</title></head>
        <body>
        <!-- comment -->
        <iframe src="/fn?abc123"></iframe>
        </body></html>
    """.trimIndent()

    private fun iframeHtml(): String = """
        <html><body>
        <script>
        var sign = 'iframeSignValue';
        $.ajax({
          url: '/ajaxm.php',
          type: 'post',
          data: { 'action': 'downprocess', 'sign': sign, 'ves': 1 }
        });
        </script>
        </body></html>
    """.trimIndent()

    private fun passwordShareHtml(): String = """
        <html><head><title>加密文件.zip - 蓝奏云</title></head>
        <body>
        <div id="pwd"></div>
        <script>
        var pwdSign = 'pwdSignValue';
        $.ajax({
          url: '/ajaxm.php',
          type: 'post',
          data: { 'action': 'downprocess', 'sign': pwdSign }
        });
        </script>
        </body></html>
    """.trimIndent()

    @After
    fun tearDown() {
        runCatching { server.shutdown() }
        runCatching { evilServer.shutdown() }
        runCatching { client.dispatcher.executorService.shutdown() }
        runCatching { client.connectionPool.evictAll() }
    }

    private fun shareUrl(): String = server.url("/iShareTest").toString()

    private fun origin(): String {
        val url = server.url("/")
        val portPart = if (url.port != 80 && url.port != 443) ":${url.port}" else ""
        return "${url.scheme}://${url.host}$portPart"
    }

    private fun shareEntry(shareUrl: String, name: String = "测试文件.zip", size: Long = 0L) = DriveEntry(
        id = shareUrl,
        name = name,
        path = shareUrl,
        isDir = false,
        sizeBytes = size,
        panId = PanId.LANZOU,
        driverId = "lanzou"
    )

    @Test
    fun capabilitiesAndUnsupportedSurfacesMatchDesktop() = runBlocking {
        assertEquals("lanzou", driver.id)
        assertEquals(PanId.LANZOU, driver.panId)
        assertEquals("蓝奏云", driver.displayName)
        assertFalse(driver.capabilities.browse)
        assertFalse(driver.capabilities.search)
        assertTrue(driver.capabilities.directDownload)
        assertTrue(driver.capabilities.shareResolve)
        assertEquals(AuthKind.NONE, driver.capabilities.authKind)

        val status = driver.checkAuth()
        assertTrue(status.authenticated)
        assertTrue(status.detail.contains("解析"))

        val listError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(listError is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (listError as DriverError).code)
        assertFalse((listError as DriverError).retryable)

        val folderDownload = runCatching {
            driver.resolveDownload(
                DriveEntry(
                    id = shareUrl(),
                    name = "folder",
                    path = shareUrl(),
                    isDir = true,
                    panId = PanId.LANZOU,
                    driverId = "lanzou"
                )
            )
        }.exceptionOrNull()
        assertTrue(folderDownload is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folderDownload as DriverError).code)
    }

    @Test
    fun rejectsInvalidShareUrls() = runBlocking {
        val host = server.url("/").host
        val invalidUrls = listOf(
            "",
            "   ",
            "not-a-url",
            "ftp://$host/iAbcd",
            "https://example.com/iAbcd",
            "http://user:pw@$host/iAbcd",
            "http://$host/account.php?action=login",
            "http://$host/mydisk.php",
            "http://$host/iAbcd\u0001bad"
        )
        for (url in invalidUrls) {
            val error = runCatching { driver.resolveShareLink(url) }.exceptionOrNull()
            assertTrue("expected DriverError for $url", error is DriverError)
            assertEquals(DriverErrorCode.INVALID_INPUT, (error as DriverError).code)
            assertFalse(error.retryable)
        }
        assertEquals(0, server.requestCount)
    }

    @Test
    fun resolvesPasswordlessShareViaIframeAndAjax() = runBlocking {
        val url = shareUrl()
        val origin = origin()
        val result = driver.resolveShareLink(url)
        assertEquals(server.url("/cdn/final.zip").toString(), result.url)
        assertEquals("测试文件.zip", result.fileName)
        assertEquals(8, result.recommendedThreads)
        assertEquals(
            LanzouDriverOptions.LANZOU_USER_AGENT,
            result.headers["User-Agent"]
        )
        assertEquals("zh-CN,zh;q=0.9", result.headers["Accept-Language"])
        assertEquals("$origin/", result.headers["Referer"])

        assertEquals("$origin/", shareReferers.first())
        assertTrue(shareUAs.first().orEmpty().contains("Chrome/132.0.0.0"))
        assertEquals("zh-CN,zh;q=0.9", shareAcceptLanguages.first())

        assertEquals(1, iframeUrls.size)
        assertTrue(iframeUrls.first().contains("/fn?abc123"))
        assertEquals(url, iframeReferers.first())

        assertEquals(1, ajaxBodies.size)
        val body = ajaxBodies.first()
        assertTrue(body.contains("action=downprocess"))
        assertTrue(body.contains("sign=iframeSignValue"))
        assertTrue(body.contains("ves=1"))
        assertFalse(body.contains("p="))
        assertEquals(iframeUrls.first(), ajaxReferers.first())
        assertEquals(origin, ajaxOrigins.first())
        assertEquals("XMLHttpRequest", ajaxRequestedWiths.first())
        assertTrue(ajaxContentTypes.first().orEmpty().startsWith("application/x-www-form-urlencoded"))

        assertEquals(1, intermediateReferers.size)
        assertEquals("$origin/", intermediateReferers.first())
        assertEquals(LanzouDriverOptions.LANZOU_USER_AGENT, intermediateUAs.first())
        assertEquals("zh-CN,zh;q=0.9", intermediateAcceptLanguages.first())
    }

    @Test
    fun resolvesPasswordShareCachesResultAndSupportsResolveDownload() = runBlocking {
        mode.set("password")
        val url = shareUrl()
        val origin = origin()

        val missingPassword = runCatching { driver.resolveShareLink(url) }.exceptionOrNull()
        assertTrue(missingPassword is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (missingPassword as DriverError).code)
        assertTrue(missingPassword.message.orEmpty().contains("提取密码"))
        assertFalse((missingPassword as DriverError).retryable)
        assertTrue(ajaxBodies.isEmpty())

        val result = driver.resolveShareLink(url, "1234")
        assertEquals(server.url("/cdn/final.zip").toString(), result.url)
        assertEquals("加密文件.zip", result.fileName)
        assertEquals("$origin/", result.headers["Referer"])
        assertEquals(1, ajaxBodies.size)
        val body = ajaxBodies.first()
        assertTrue(body.contains("p=1234"))
        assertTrue(body.contains("action=downprocess"))
        assertTrue(body.contains("sign=pwdSignValue"))
        assertEquals(origin, ajaxOrigins.first())

        val requestsBefore = server.requestCount
        val cachedResult = driver.resolveDownload(shareEntry(url, "加密文件.zip", size = 2048L))
        assertEquals(server.url("/cdn/final.zip").toString(), cachedResult.url)
        assertEquals("加密文件.zip", cachedResult.fileName)
        assertEquals(2048L, cachedResult.sizeBytes)
        assertEquals(8, cachedResult.recommendedThreads)
        assertEquals("$origin/", cachedResult.headers["Referer"])
        assertEquals(requestsBefore, server.requestCount)
    }

    @Test
    fun mapsWrongPasswordExpiredLinkAndRateLimit() = runBlocking {
        mode.set("wrongPwd")
        val wrongPassword = runCatching { driver.resolveShareLink(shareUrl(), "0000") }.exceptionOrNull()
        assertTrue(wrongPassword is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (wrongPassword as DriverError).code)
        assertTrue(wrongPassword.message.orEmpty().contains("提取密码不正确或已失效"))
        assertFalse((wrongPassword as DriverError).retryable)

        mode.set("expired")
        val expired = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(expired is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (expired as DriverError).code)
        assertTrue(expired.message.orEmpty().contains("取消分享"))
        assertFalse((expired as DriverError).retryable)

        mode.set("429")
        val rateLimited = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(rateLimited is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (rateLimited as DriverError).code)
        assertTrue((rateLimited as DriverError).retryable)

        mode.set("ajaxRate")
        val ajaxRate = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(ajaxRate is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (ajaxRate as DriverError).code)
        assertTrue((ajaxRate as DriverError).retryable)
    }

    @Test
    fun mapsWafFolderUnknownPageAndIntermediateRedirectVariants() = runBlocking {
        mode.set("waf")
        val waf = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(waf is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (waf as DriverError).code)
        assertTrue((waf as DriverError).retryable)
        assertTrue(waf.message.orEmpty().contains("人机校验"))

        mode.set("folder")
        val folder = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(folder is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folder as DriverError).code)
        assertFalse((folder as DriverError).retryable)

        mode.set("unrecognized")
        val unknownPage = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(unknownPage is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (unknownPage as DriverError).code)
        assertFalse((unknownPage as DriverError).retryable)
        assertTrue(unknownPage.message.orEmpty().contains("未能识别"))

        mode.set("badRedirect")
        val badRedirect = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(badRedirect is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (badRedirect as DriverError).code)
        assertFalse((badRedirect as DriverError).retryable)
        assertTrue(badRedirect.message.orEmpty().contains("协议不受支持"))

        mode.set("noRedirect200")
        val direct200 = driver.resolveShareLink(shareUrl())
        assertEquals(server.url("/file/abc123.zip").toString(), direct200.url)
        assertEquals("测试文件.zip", direct200.fileName)
    }

    @Test
    fun resolveDownloadWithoutCachedPasswordRequiresExtractionPassword() = runBlocking {
        mode.set("password")
        val error = runCatching { driver.resolveDownload(shareEntry(shareUrl())) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (error as DriverError).code)
        assertTrue(error.message.orEmpty().contains("提取密码"))
    }

    @Test
    fun cacheExpiresAfterConfiguredTtl() = runBlocking {
        var now = 1_000_000L
        val host = server.url("/").host
        val ttlDriver = LanzouDriver(
            LanzouDriverOptions(
                httpClient = client,
                allowCleartextTestHosts = true,
                allowedShareHostSuffixes = listOf(host),
                now = { now }
            )
        )
        val url = shareUrl()
        ttlDriver.resolveShareLink(url)
        val cached = ttlDriver.resolveDownload(shareEntry(url))
        assertEquals(server.url("/cdn/final.zip").toString(), cached.url)

        now += LanzouDriverOptions.CACHE_TTL_MS + 1
        val requestsBefore = server.requestCount
        ttlDriver.resolveDownload(shareEntry(url))
        assertTrue(server.requestCount > requestsBefore)
    }

    @Test
    fun rejectsInternalOrNonHttpsDownloadDomBeforeRequest() = runBlocking {
        mode.set("maliciousDom")
        val internal = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(internal is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (internal as DriverError).code)
        assertFalse(internal.retryable)
        assertEquals(0, evilServer.requestCount)

        mode.set("maliciousDomMetadata")
        val metadata = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(metadata is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (metadata as DriverError).code)
        assertTrue(metadata.message.orEmpty().contains("内网"))
        assertEquals(0, evilServer.requestCount)

        mode.set("maliciousDomPrivate")
        val privateHost = runCatching { driver.resolveShareLink(shareUrl()) }.exceptionOrNull()
        assertTrue(privateHost is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (privateHost as DriverError).code)
        assertTrue(privateHost.message.orEmpty().contains("内网"))
        assertEquals(0, evilServer.requestCount)
    }

    @Test
    fun rejectsExternalRedirectsWithoutForwardingPassword() = runBlocking {
        mode.set("redirectExternal")
        val redirect = runCatching { driver.resolveShareLink(shareUrl(), "1234") }.exceptionOrNull()
        assertTrue(redirect is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (redirect as DriverError).code)
        assertFalse(redirect.retryable)
        assertTrue(redirect.message.orEmpty().contains("不受信任"))
        assertEquals(0, evilServer.requestCount)
        assertTrue(ajaxBodies.isEmpty())

        mode.set("redirectExternalHttps")
        val httpsRedirect = runCatching { driver.resolveShareLink(shareUrl(), "1234") }.exceptionOrNull()
        assertTrue(httpsRedirect is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (httpsRedirect as DriverError).code)
        assertTrue(httpsRedirect.message.orEmpty().contains("不受信任"))
        assertTrue(ajaxBodies.isEmpty())
    }

    @Test
    fun followsBoundedSameHostRedirects() = runBlocking {
        mode.set("sameHostRedirect")
        val result = driver.resolveShareLink(shareUrl())
        assertEquals(server.url("/cdn/final.zip").toString(), result.url)
        assertEquals("测试文件.zip", result.fileName)
        assertEquals(server.url("/iShareReal").toString(), iframeReferers.first())
    }
}
