package com.linkswift.core.driver

import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.PanId
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.security.MessageDigest
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class TCloudDriverTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var driver: TCloudDriver
    private lateinit var mode: AtomicReference<String>
    private lateinit var cachedToken: AtomicReference<String?>
    private val ssoCalls = AtomicInteger(0)
    private val ssoPaths = Collections.synchronizedList(mutableListOf<String>())
    private val ssoCookies = Collections.synchronizedList(mutableListOf<String?>())
    private val ssoAccepts = Collections.synchronizedList(mutableListOf<String?>())
    private val listUrls = Collections.synchronizedList(mutableListOf<String>())
    private val listAccessTokens = Collections.synchronizedList(mutableListOf<String?>())
    private val listTimestamps = Collections.synchronizedList(mutableListOf<String?>())
    private val listSignatures = Collections.synchronizedList(mutableListOf<String?>())
    private val listSignTypes = Collections.synchronizedList(mutableListOf<String?>())
    private val listAccepts = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadUrls = Collections.synchronizedList(mutableListOf<String>())
    private val downloadAccessTokens = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadSignatures = Collections.synchronizedList(mutableListOf<String?>())
    private val ssoFinalHits = AtomicInteger(0)
    private val invalidSessionRemaining = AtomicInteger(0)

    private val fixedNow = 1_700_000_000_000L
    private val cookieHeader = "COOKIE_LOGIN_USER=tcloudCookieUser; SSON=tcloudSsonValue"
    private var hasAuth = true
    private var clearCalls = 0

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()
        mode = AtomicReference("normal")
        cachedToken = AtomicReference(null)
        val base = server.url("/").toString().trimEnd('/')
        val host = server.url("/").host
        val options = TCloudDriverOptions(
            getCookieHeader = { cookieHeader },
            hasAuthCookies = { hasAuth },
            clearAuthCookies = { clearCalls++ },
            getCachedToken = { cachedToken.get() },
            saveCachedToken = { cachedToken.set(it) },
            clearCachedToken = { cachedToken.set(null) },
            httpClient = client,
            apiBaseUrl = base,
            ssoBaseUrl = base,
            now = { fixedNow },
            allowCleartextTestHosts = true,
            allowedDownloadHostSuffixes = listOf(host),
            allowedSsoHostSuffixes = listOf(host)
        )
        driver = TCloudDriver(options)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/open/oauth2/ssoH5.action" -> {
                        ssoCalls.incrementAndGet()
                        ssoPaths.add(path)
                        ssoCookies.add(request.getHeader("Cookie"))
                        ssoAccepts.add(request.getHeader("Accept"))
                        when (mode.get()) {
                            "sso401" -> MockResponse().setResponseCode(401)
                            "ssoRedirect" -> redirectResponse(
                                server.url("/sso/callback?accessToken=tcloudRedirectToken").toString()
                            )
                            "ssoChain" -> redirectResponse("/sso/step2")
                            else -> jsonResponse("""{"accessToken":"tcloudSsoTokenOne"}""")
                        }
                    }
                    "/sso/step2" -> {
                        ssoPaths.add(path)
                        redirectResponse("/sso/final?accessToken=tcloudChainToken")
                    }
                    "/sso/final" -> {
                        ssoFinalHits.incrementAndGet()
                        jsonResponse("""{"accessToken":"shouldNotUse"}""")
                    }
                    "/open/file/listFiles.action" -> {
                        listUrls.add(request.requestUrl.toString())
                        listAccessTokens.add(request.getHeader("Accesstoken"))
                        listTimestamps.add(request.getHeader("Timestamp"))
                        listSignatures.add(request.getHeader("Signature"))
                        listSignTypes.add(request.getHeader("Sign-Type"))
                        listAccepts.add(request.getHeader("Accept"))
                        if (invalidSessionRemaining.getAndUpdate { if (it > 0) it - 1 else 0 } > 0) {
                            jsonResponse("""{"res_code":"InvalidSessionKey"}""")
                        } else {
                            when (mode.get()) {
                                "401" -> MockResponse().setResponseCode(401)
                                "403" -> MockResponse().setResponseCode(403)
                                "429" -> MockResponse().setResponseCode(429)
                                "404" -> MockResponse().setResponseCode(404)
                                "notFoundCode" -> jsonResponse("""{"res_code":"FileNotFound"}""")
                                "resError" -> jsonResponse("""{"res_code":-1}""")
                                "upstream500" -> MockResponse().setResponseCode(500)
                                "invalidJson" -> MockResponse().setResponseCode(200).setBody("not-json")
                                else -> jsonResponse(LIST_BODY)
                            }
                        }
                    }
                    "/open/file/getFileDownloadUrl.action" -> {
                        downloadUrls.add(request.requestUrl.toString())
                        downloadAccessTokens.add(request.getHeader("Accesstoken"))
                        downloadSignatures.add(request.getHeader("Signature"))
                        when (mode.get()) {
                            "dl401" -> MockResponse().setResponseCode(401)
                            "dlEmpty" -> jsonResponse("""{"res_code":0}""")
                            "dlUntrusted" -> jsonResponse(
                                """{"res_code":0,"fileDownloadUrl":"https://evil.example.com/file"}"""
                            )
                            else -> jsonResponse(
                                """{"res_code":0,"fileDownloadUrl":"${server.url("/cdn/movie.mkv?token=cdnUrlSecret")}"}"""
                            )
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
    }

    @After
    fun tearDown() {
        runCatching { server.shutdown() }
        runCatching { client.dispatcher.executorService.shutdown() }
        runCatching { client.connectionPool.evictAll() }
    }

    private fun jsonResponse(body: String): MockResponse =
        MockResponse().setResponseCode(200).setHeader("Content-Type", "application/json").setBody(body)

    private fun redirectResponse(location: String): MockResponse =
        MockResponse().setResponseCode(302).setHeader("Location", location)

    private fun fileEntry(
        id: String,
        name: String = "movie.mkv",
        sizeBytes: Long = 0L,
        isDir: Boolean = false
    ) = DriveEntry(
        id = id,
        name = name,
        path = "/$name",
        isDir = isDir,
        sizeBytes = sizeBytes,
        panId = PanId.TCLOUD,
        driverId = "tcloud"
    )

    private fun md5Hex(input: String): String {
        val digest = MessageDigest.getInstance("MD5").digest(input.toByteArray(Charsets.UTF_8))
        return buildString(digest.size * 2) {
            for (byte in digest) {
                val value = byte.toInt() and 0xff
                append("0123456789abcdef"[value ushr 4])
                append("0123456789abcdef"[value and 0x0f])
            }
        }
    }

    private fun expectedListSignature(token: String, timestamp: String): String {
        val canonical = listOf(
            "AccessToken=$token",
            "Timestamp=$timestamp",
            "descending=false",
            "folderId=-11",
            "iconOption=5",
            "mediaType=0",
            "orderBy=filename",
            "pageNum=1",
            "pageSize=100"
        ).joinToString("&")
        return md5Hex(canonical)
    }

    private fun expectedDownloadSignature(token: String, timestamp: String, fileId: String): String {
        val canonical = "AccessToken=$token&Timestamp=$timestamp&fileId=$fileId"
        return md5Hex(canonical)
    }

    private fun assertNoSecrets(error: DriverError) {
        val message = error.message.orEmpty()
        assertFalse(message.contains("tcloudCookieUser"))
        assertFalse(message.contains("tcloudSsonValue"))
        assertFalse(message.contains("tcloudSsoTokenOne"))
        assertFalse(message.contains("cachedTcloudToken"))
        assertFalse(message.contains("tcloudRedirectToken"))
    }

    @Test
    fun checkAuthAcceptsCachedTokenOrAuthCookies() = runBlocking {
        val initial = driver.checkAuth()
        assertTrue(initial.authenticated)
        assertEquals("已登录天翼云盘", initial.detail)

        hasAuth = false
        cachedToken.set("cachedTcloudToken")
        assertTrue(driver.checkAuth().authenticated)

        cachedToken.set("bad token")
        assertFalse(driver.checkAuth().authenticated)

        hasAuth = true
        assertTrue(driver.checkAuth().authenticated)
        val noCookieDriver = TCloudDriver(
            TCloudDriverOptions(
                getCookieHeader = { "" },
                hasAuthCookies = { false },
                getCachedToken = { null },
                httpClient = client,
                apiBaseUrl = server.url("/").toString().trimEnd('/'),
                ssoBaseUrl = server.url("/").toString().trimEnd('/'),
                allowCleartextTestHosts = true
            )
        )
        assertFalse(noCookieDriver.checkAuth().authenticated)
    }

    @Test
    fun missingAuthFailsFastWithoutNetwork() = runBlocking {
        hasAuth = false
        val error = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (error as DriverError).code)
        assertFalse(error.retryable)
        assertTrue(error.message.orEmpty().contains("未登录"))
        assertEquals(0, ssoCalls.get())
        val status = driver.checkAuth()
        assertFalse(status.authenticated)
        assertEquals("天翼云盘未登录，请先登录", status.detail)
    }

    @Test
    fun listDirSignsRequestsAndPaginates() = runBlocking {
        val page = driver.listDir(null, null)
        assertEquals("tcloud", page.driverId)
        assertEquals("/", page.path)
        assertEquals("-11", page.dirId)
        assertEquals(2, page.entries.size)
        assertTrue(page.entries[0].isDir)
        assertEquals("1001", page.entries[0].id)
        assertEquals("docs", page.entries[0].name)
        assertEquals("/docs", page.entries[0].path)
        assertEquals("-11", page.entries[0].parentId)
        assertEquals(0L, page.entries[0].sizeBytes)
        assertEquals(1_699_971_200_000L, page.entries[0].updatedAtEpochMs)
        assertFalse(page.entries[1].isDir)
        assertEquals("1002", page.entries[1].id)
        assertEquals("movie.mkv", page.entries[1].name)
        assertEquals("/movie.mkv", page.entries[1].path)
        assertEquals("1001", page.entries[1].parentId)
        assertEquals(4567L, page.entries[1].sizeBytes)
        assertEquals(1_700_000_000_000L, page.entries[1].updatedAtEpochMs)
        assertTrue(page.hasMore)
        assertEquals("2", page.nextCursor)
        assertEquals(1, page.breadcrumbs.size)
        assertEquals("全部文件", page.breadcrumbs[0].label)
        assertEquals("/", page.breadcrumbs[0].path)
        assertEquals("-11", page.breadcrumbs[0].dirId)

        assertEquals(1, ssoCalls.get())
        assertEquals("tcloudSsoTokenOne", cachedToken.get())
        assertEquals(cookieHeader, ssoCookies.first())
        assertEquals("application/json;charset=UTF-8", ssoAccepts.first())

        val listUrl = listUrls.first().toHttpUrlOrNull()
        assertNotNull(listUrl)
        assertEquals("-11", listUrl!!.queryParameter("folderId"))
        assertEquals("1", listUrl.queryParameter("pageNum"))
        assertEquals("100", listUrl.queryParameter("pageSize"))
        assertEquals("filename", listUrl.queryParameter("orderBy"))
        assertEquals("false", listUrl.queryParameter("descending"))
        assertEquals("0", listUrl.queryParameter("mediaType"))
        assertEquals("5", listUrl.queryParameter("iconOption"))
        assertEquals("tcloudSsoTokenOne", listAccessTokens.first())
        assertEquals(fixedNow.toString(), listTimestamps.first())
        assertEquals("1", listSignTypes.first())
        assertEquals("application/json;charset=UTF-8", listAccepts.first())
        assertEquals(
            expectedListSignature("tcloudSsoTokenOne", fixedNow.toString()),
            listSignatures.first()
        )

        val second = driver.listDir("1001", "2")
        assertEquals("1001", second.dirId)
        assertEquals("/1001", second.path)
        assertEquals(2, second.breadcrumbs.size)
        assertEquals("1001", second.breadcrumbs[1].label)
        assertEquals("/1001", second.breadcrumbs[1].path)
        assertEquals("1001", second.breadcrumbs[1].dirId)
        assertFalse(second.hasMore)
        assertNull(second.nextCursor)
        assertEquals(2, listUrls.size)
        val secondUrl = listUrls.last().toHttpUrlOrNull()!!
        assertEquals("1001", secondUrl.queryParameter("folderId"))
        assertEquals("2", secondUrl.queryParameter("pageNum"))
        assertEquals(1, ssoCalls.get())

        val badDir = runCatching { driver.listDir("not-a-number", null) }.exceptionOrNull()
        assertTrue(badDir is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (badDir as DriverError).code)
    }

    @Test
    fun ssoExtractsTokenFromRedirectLocationAndChain() = runBlocking {
        mode.set("ssoRedirect")
        driver.listDir(null, null)
        assertEquals("tcloudRedirectToken", cachedToken.get())
        assertEquals("tcloudRedirectToken", listAccessTokens.last())
        assertEquals(listOf("/open/oauth2/ssoH5.action"), ssoPaths.toList())
        assertEquals(0, ssoFinalHits.get())

        cachedToken.set(null)
        ssoPaths.clear()
        listAccessTokens.clear()
        mode.set("ssoChain")
        driver.listDir(null, null)
        assertEquals("tcloudChainToken", cachedToken.get())
        assertEquals("tcloudChainToken", listAccessTokens.last())
        assertEquals(
            listOf("/open/oauth2/ssoH5.action", "/sso/step2"),
            ssoPaths.toList()
        )
        assertEquals(0, ssoFinalHits.get())
    }

    @Test
    fun resolveDownloadValidatesUrlAndNeverForwardsCredentials() = runBlocking {
        val result = driver.resolveDownload(fileEntry("1002", "movie.mkv", 4567L))
        assertEquals(server.url("/cdn/movie.mkv?token=cdnUrlSecret").toString(), result.url)
        assertEquals("movie.mkv", result.fileName)
        assertEquals(4567L, result.sizeBytes)
        assertEquals(16, result.recommendedThreads)
        assertTrue(result.headers.isEmpty())
        assertTrue(result.mirrorUrls.isEmpty())
        assertNull(result.serverSpeedCapHint)

        val downloadUrl = downloadUrls.first().toHttpUrlOrNull()!!
        assertEquals("1002", downloadUrl.queryParameter("fileId"))
        assertEquals("tcloudSsoTokenOne", downloadAccessTokens.first())
        assertEquals(
            expectedDownloadSignature("tcloudSsoTokenOne", fixedNow.toString(), "1002"),
            downloadSignatures.first()
        )

        val requestCount = downloadUrls.size
        val folderError = runCatching {
            driver.resolveDownload(fileEntry("1001", "docs", 0L, isDir = true))
        }.exceptionOrNull()
        assertTrue(folderError is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folderError as DriverError).code)
        assertEquals(requestCount, downloadUrls.size)

        val invalid = runCatching { driver.resolveDownload(fileEntry("abc", "bad")) }.exceptionOrNull()
        assertTrue(invalid is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (invalid as DriverError).code)

        mode.set("dlEmpty")
        val empty = runCatching { driver.resolveDownload(fileEntry("1002")) }.exceptionOrNull()
        assertTrue(empty is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (empty as DriverError).code)

        mode.set("dlUntrusted")
        val untrusted = runCatching { driver.resolveDownload(fileEntry("1002")) }.exceptionOrNull()
        assertTrue(untrusted is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (untrusted as DriverError).code)
        assertFalse((untrusted as DriverError).retryable)
        assertNoSecrets(untrusted)
        mode.set("normal")
    }

    @Test
    fun mapsHttpAndBusinessErrorsWithoutLeakingSecrets() = runBlocking {
        cachedToken.set("cachedTcloudToken")

        mode.set("403")
        val forbidden = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(forbidden is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (forbidden as DriverError).code)
        assertFalse(forbidden.retryable)
        assertTrue(forbidden.message.orEmpty().contains("无权限访问该天翼云盘资源"))
        assertNoSecrets(forbidden)

        mode.set("429")
        val rateLimited = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(rateLimited is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (rateLimited as DriverError).code)
        assertTrue(rateLimited.retryable)

        mode.set("404")
        val notFound = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(notFound is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (notFound as DriverError).code)
        assertFalse(notFound.retryable)

        mode.set("notFoundCode")
        val notFoundCode = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(notFoundCode is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (notFoundCode as DriverError).code)

        mode.set("resError")
        val resError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(resError is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (resError as DriverError).code)
        assertTrue(resError.retryable)

        mode.set("upstream500")
        val upstream = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(upstream is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (upstream as DriverError).code)
        assertTrue(upstream.retryable)

        mode.set("invalidJson")
        val invalidJson = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(invalidJson is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (invalidJson as DriverError).code)
        assertTrue(invalidJson.retryable)

        mode.set("401")
        val ssoBefore = ssoCalls.get()
        val authError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(authError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (authError as DriverError).code)
        assertFalse(authError.retryable)
        assertNoSecrets(authError)
        assertEquals(ssoBefore + 1, ssoCalls.get())
        assertEquals("tcloudSsoTokenOne", cachedToken.get())
        mode.set("normal")
    }

    @Test
    fun invalidSessionKeyRefreshesTokenOnceAndRetries() = runBlocking {
        cachedToken.set("staleTcloudToken")
        invalidSessionRemaining.set(1)
        val page = driver.listDir(null, null)
        assertEquals(2, page.entries.size)
        assertEquals("tcloudSsoTokenOne", cachedToken.get())
        assertEquals(1, ssoCalls.get())
        assertEquals(2, listAccessTokens.size)
        assertEquals("staleTcloudToken", listAccessTokens[0])
        assertEquals("tcloudSsoTokenOne", listAccessTokens[1])

        cachedToken.set("secondStaleToken")
        invalidSessionRemaining.set(2)
        val error = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (error as DriverError).code)
        assertFalse(error.retryable)
        assertEquals(2, ssoCalls.get())
        assertNoSecrets(error as DriverError)
    }

    @Test
    fun ssoFailureMapsToAuthExpiredAndLogoutClearsState() = runBlocking {
        mode.set("sso401")
        val error = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (error as DriverError).code)
        assertFalse(error.retryable)
        assertNoSecrets(error as DriverError)
        assertFalse((error as DriverError).message.orEmpty().contains("cookie"))

        mode.set("normal")
        cachedToken.set("cachedTcloudToken")
        assertTrue(driver.logout())
        assertNull(cachedToken.get())
        assertEquals(1, clearCalls)
    }

    private companion object {
        val LIST_BODY = """
            {"res_code":0,
             "fileListAO":{
               "count":150,
               "folderList":[{"id":1001,"name":"docs","parentId":-11,"lastOpTime":"2023-11-14 22:13:20"}],
               "fileList":[{"id":1002,"name":"movie.mkv","parentId":"1001","size":4567,"lastOpTime":1700000000000}]
             }}
        """.trimIndent()
    }
}
