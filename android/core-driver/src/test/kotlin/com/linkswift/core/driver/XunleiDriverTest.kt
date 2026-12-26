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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class XunleiDriverTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var driver: XunleiDriver
    private lateinit var mode: AtomicReference<String>
    private lateinit var credsRef: AtomicReference<XunleiCredentials?>
    private val error9Remaining = AtomicInteger(0)
    private val savedCredentials = Collections.synchronizedList(mutableListOf<XunleiCredentials>())
    private val listUrls = Collections.synchronizedList(mutableListOf<String>())
    private val listAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val listCaptchaHeaders = Collections.synchronizedList(mutableListOf<String?>())
    private val listDeviceHeaders = Collections.synchronizedList(mutableListOf<String?>())
    private val listAccepts = Collections.synchronizedList(mutableListOf<String?>())
    private val detailUrls = Collections.synchronizedList(mutableListOf<String>())
    private val detailAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val detailCaptchaHeaders = Collections.synchronizedList(mutableListOf<String?>())
    private val detailDeviceHeaders = Collections.synchronizedList(mutableListOf<String?>())
    private val captchaBodies = Collections.synchronizedList(mutableListOf<String>())
    private val captchaContentTypes = Collections.synchronizedList(mutableListOf<String?>())
    private val captchaAccepts = Collections.synchronizedList(mutableListOf<String?>())
    private var clearCalls = 0

    private val fixedNow = 1_700_000_000_000L

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()
        mode = AtomicReference("normal")
        credsRef = AtomicReference(
            XunleiCredentials(
                accessToken = "xunleiAccessTokenOne",
                tokenType = "Bearer",
                clientId = "clientId123",
                userId = "user42",
                deviceId = "device123"
            )
        )
        val base = server.url("/").toString().trimEnd('/')
        val host = server.url("/").host
        val options = XunleiDriverOptions(
            getCredentials = { credsRef.get() },
            saveCredentials = { updated ->
                credsRef.set(updated)
                savedCredentials.add(updated)
            },
            clearCredentials = { clearCalls++ },
            httpClient = client,
            apiBaseUrl = base,
            captchaBaseUrl = base,
            now = { fixedNow },
            allowCleartextTestHosts = true,
            allowedDownloadHostSuffixes = listOf(host)
        )
        driver = XunleiDriver(options)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when {
                    path == "/drive/v1/files" -> {
                        listUrls.add(request.requestUrl.toString())
                        listAuths.add(request.getHeader("Authorization"))
                        listCaptchaHeaders.add(request.getHeader("X-Captcha-Token"))
                        listDeviceHeaders.add(request.getHeader("X-Device-Id"))
                        listAccepts.add(request.getHeader("Accept"))
                        if (error9Remaining.getAndUpdate { if (it > 0) it - 1 else 0 } > 0) {
                            jsonResponse("""{"error_code":9}""")
                        } else {
                            when (mode.get()) {
                                "401" -> MockResponse().setResponseCode(401)
                                "403" -> MockResponse().setResponseCode(403)
                                "404" -> MockResponse().setResponseCode(404)
                                "429" -> MockResponse().setResponseCode(429)
                                "500" -> MockResponse().setResponseCode(500)
                                "err16" -> jsonResponse("""{"error_code":16}""")
                                "unauth" -> jsonResponse("""{"error":"unauthenticated"}""")
                                "upstreamCode" -> jsonResponse("""{"error_code":123}""")
                                "invalidJson" -> MockResponse().setResponseCode(200).setBody("oops")
                                else -> {
                                    if (request.requestUrl?.queryParameter("page_token") == "pageToken2") {
                                        jsonResponse("""{"files":[],"next_page_token":""}""")
                                    } else {
                                        jsonResponse(LIST_BODY)
                                    }
                                }
                            }
                        }
                    }
                    path == "/drive/v1/files/f1" -> {
                        detailUrls.add(request.requestUrl.toString())
                        detailAuths.add(request.getHeader("Authorization"))
                        detailCaptchaHeaders.add(request.getHeader("X-Captcha-Token"))
                        detailDeviceHeaders.add(request.getHeader("X-Device-Id"))
                        when (mode.get()) {
                            "detail401" -> MockResponse().setResponseCode(401)
                            "detail404" -> MockResponse().setResponseCode(404)
                            "detailEmpty" -> jsonResponse("""{"id":"f1","name":"movie.mkv"}""")
                            "detailUntrusted" -> jsonResponse(
                                """{"id":"f1","web_content_link":"https://evil.example.com/file"}"""
                            )
                            "detailSizeZero" -> jsonResponse(
                                """{"id":"f1","size":"0","web_content_link":"${server.url("/cdn/movie.mkv")}"}"""
                            )
                            else -> jsonResponse(detailBody())
                        }
                    }
                    path == "/v1/shield/captcha/init" -> {
                        captchaBodies.add(request.body.readUtf8())
                        captchaContentTypes.add(request.getHeader("Content-Type"))
                        captchaAccepts.add(request.getHeader("Accept"))
                        when (mode.get()) {
                            "captchaUrl" -> jsonResponse("""{"url":"https://captcha.example.com/challenge"}""")
                            "captchaFail" -> jsonResponse("""{"captcha_token":""}""")
                            "captchaNoToken" -> jsonResponse("""{"expires_in":3600}""")
                            else -> jsonResponse(
                                """{"captcha_token":"captchaTokenNine","expires_in":3600}"""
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

    private fun detailBody(): String {
        val cdn = server.url("/cdn/movie.mkv?auth=cdnSecret").toString()
        val mirror1 = server.url("/mirror/movie.mkv").toString()
        val mirror2 = server.url("/mirror2/movie.mkv").toString()
        return """{"id":"f1","name":"movie.mkv","size":"4567","web_content_link":"$cdn","mirrors":["$mirror1",{"url":"$mirror2"},{"url":"https://evil.example.com/bad"},123]}"""
    }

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
        panId = PanId.XUNLEI,
        driverId = "xunlei"
    )

    private fun assertNoSecrets(error: DriverError) {
        val message = error.message.orEmpty()
        assertFalse(message.contains("xunleiAccessTokenOne"))
        assertFalse(message.contains("captchaTokenNine"))
        assertFalse(message.contains("cdnSecret"))
    }

    @Test
    fun checkAuthValidatesAccessToken() = runBlocking {
        val initial = driver.checkAuth()
        assertTrue(initial.authenticated)
        assertEquals("已登录迅雷云盘", initial.detail)

        credsRef.set(null)
        assertFalse(driver.checkAuth().authenticated)

        credsRef.set(XunleiCredentials(accessToken = "   "))
        assertFalse(driver.checkAuth().authenticated)

        credsRef.set(XunleiCredentials(accessToken = "x".repeat(4097)))
        assertFalse(driver.checkAuth().authenticated)

        credsRef.set(XunleiCredentials(accessToken = "bad\u0001token"))
        assertFalse(driver.checkAuth().authenticated)

        credsRef.set(XunleiCredentials(accessToken = "xunleiAccessTokenOne"))
        assertTrue(driver.checkAuth().authenticated)
        val unauthorized = driver.checkAuth()
        assertTrue(unauthorized.authenticated)
    }

    @Test
    fun listDirUsesQueryFiltersAndParsesFiles() = runBlocking {
        val page = driver.listDir(null, null)
        assertEquals("xunlei", page.driverId)
        assertEquals("/", page.path)
        assertEquals("", page.dirId)
        assertEquals(2, page.entries.size)
        assertTrue(page.entries[0].isDir)
        assertEquals("d1", page.entries[0].id)
        assertEquals("docs", page.entries[0].name)
        assertEquals("/docs", page.entries[0].path)
        assertEquals(0L, page.entries[0].sizeBytes)
        assertEquals(1_700_000_000_000L, page.entries[0].updatedAtEpochMs)
        assertEquals("root1", page.entries[0].parentId)
        assertFalse(page.entries[1].isDir)
        assertEquals("f1", page.entries[1].id)
        assertEquals("movie.mkv", page.entries[1].name)
        assertEquals("/movie.mkv", page.entries[1].path)
        assertEquals(4567L, page.entries[1].sizeBytes)
        assertEquals(1_700_000_000_000L, page.entries[1].updatedAtEpochMs)
        assertEquals("root1", page.entries[1].parentId)
        assertTrue(page.hasMore)
        assertEquals("pageToken2", page.nextCursor)
        assertEquals(1, page.breadcrumbs.size)
        assertEquals("全部文件", page.breadcrumbs[0].label)
        assertEquals("/", page.breadcrumbs[0].path)
        assertEquals("", page.breadcrumbs[0].dirId)

        val firstUrl = listUrls.first().toHttpUrlOrNull()!!
        assertTrue(firstUrl.queryParameterNames.contains("parent_id"))
        assertEquals("", firstUrl.queryParameter("parent_id"))
        assertEquals("100", firstUrl.queryParameter("limit"))
        assertEquals("""{"trashed":{"eq":false}}""", firstUrl.queryParameter("filters"))
        assertFalse(firstUrl.queryParameterNames.contains("page_token"))
        assertEquals("Bearer xunleiAccessTokenOne", listAuths.first())
        assertNull(listCaptchaHeaders.first())
        assertEquals("device123", listDeviceHeaders.first())
        assertEquals("application/json", listAccepts.first())

        val second = driver.listDir("d1", "pageToken2")
        assertEquals("d1", second.dirId)
        assertEquals("/d1", second.path)
        assertEquals(0, second.entries.size)
        assertFalse(second.hasMore)
        assertNull(second.nextCursor)
        assertEquals(2, second.breadcrumbs.size)
        assertEquals("", second.breadcrumbs[0].dirId)
        assertEquals("d1", second.breadcrumbs[1].label)
        assertEquals("/d1", second.breadcrumbs[1].path)
        assertEquals("d1", second.breadcrumbs[1].dirId)
        val secondUrl = listUrls.last().toHttpUrlOrNull()!!
        assertEquals("d1", secondUrl.queryParameter("parent_id"))
        assertEquals("pageToken2", secondUrl.queryParameter("page_token"))
        assertEquals("100", secondUrl.queryParameter("limit"))
        assertEquals("""{"trashed":{"eq":false}}""", secondUrl.queryParameter("filters"))

        val requestCount = listUrls.size
        for (badDir in listOf("bad/id", "x".repeat(65))) {
            val error = runCatching { driver.listDir(badDir, null) }.exceptionOrNull()
            assertTrue(error is DriverError)
            assertEquals(DriverErrorCode.INVALID_INPUT, (error as DriverError).code)
            assertFalse(error.retryable)
        }
        assertEquals(requestCount, listUrls.size)

        credsRef.set(null)
        val missing = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(missing is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (missing as DriverError).code)
        assertTrue(missing.message.orEmpty().contains("未登录"))
        assertEquals(requestCount, listUrls.size)
    }

    @Test
    fun resolveDownloadReturnsValidatedMirrorsAndNoCredentialHeaders() = runBlocking {
        val result = driver.resolveDownload(fileEntry("f1", "movie.mkv", 4567L))
        assertEquals(server.url("/cdn/movie.mkv?auth=cdnSecret").toString(), result.url)
        assertEquals("movie.mkv", result.fileName)
        assertEquals(4567L, result.sizeBytes)
        assertEquals(16, result.recommendedThreads)
        assertTrue(result.headers.isEmpty())
        assertNull(result.serverSpeedCapHint)
        assertEquals(2, result.mirrorUrls.size)
        assertEquals(server.url("/mirror/movie.mkv").toString(), result.mirrorUrls[0])
        assertEquals(server.url("/mirror2/movie.mkv").toString(), result.mirrorUrls[1])
        assertFalse(result.mirrorUrls.any { it.contains("evil") })

        assertTrue(detailUrls.first().endsWith("/drive/v1/files/f1"))
        assertEquals("Bearer xunleiAccessTokenOne", detailAuths.first())
        assertNull(detailCaptchaHeaders.first())
        assertEquals("device123", detailDeviceHeaders.first())

        val requestCount = detailUrls.size
        val folderError = runCatching {
            driver.resolveDownload(fileEntry("d1", "docs", 0L, isDir = true))
        }.exceptionOrNull()
        assertTrue(folderError is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folderError as DriverError).code)
        assertEquals(requestCount, detailUrls.size)

        for (badId in listOf("../x", "a/b", "", "x".repeat(65))) {
            val error = runCatching { driver.resolveDownload(fileEntry(badId)) }.exceptionOrNull()
            assertTrue(error is DriverError)
            assertEquals(DriverErrorCode.INVALID_INPUT, (error as DriverError).code)
        }
        assertEquals(requestCount, detailUrls.size)

        mode.set("detailEmpty")
        val empty = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(empty is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (empty as DriverError).code)
        assertFalse(empty.retryable)
        assertNoSecrets(empty)

        mode.set("detail404")
        val notFound = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(notFound is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (notFound as DriverError).code)

        mode.set("detail401")
        val auth = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(auth is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (auth as DriverError).code)
        assertEquals(XunleiDriverOptions.AUTH_EXPIRED_MESSAGE, auth.message)
        assertNoSecrets(auth)

        mode.set("detailUntrusted")
        val untrusted = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(untrusted is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (untrusted as DriverError).code)
        assertFalse(untrusted.retryable)
        assertNoSecrets(untrusted)

        mode.set("detailSizeZero")
        val fallback = driver.resolveDownload(fileEntry("f1", "movie.mkv", 999L))
        assertEquals(999L, fallback.sizeBytes)
        mode.set("normal")
    }

    @Test
    fun captchaRefreshOnErrorCode9RetriesWithNewHeaders() = runBlocking {
        error9Remaining.set(1)
        val page = driver.listDir(null, null)
        assertEquals(2, page.entries.size)
        assertEquals(2, listUrls.size)
        assertEquals(2, listAuths.size)
        assertEquals("Bearer xunleiAccessTokenOne", listAuths[0])
        assertEquals("Bearer xunleiAccessTokenOne", listAuths[1])
        assertNull(listCaptchaHeaders[0])
        assertEquals("captchaTokenNine", listCaptchaHeaders[1])
        assertEquals("device123", listDeviceHeaders[0])
        assertEquals("device123", listDeviceHeaders[1])

        assertEquals(1, captchaBodies.size)
        val expectedBody = """{"client_id":"clientId123","action":"get:/drive/v1/about","device_id":"device123","meta":{"username":"","phone_number":"","email":"","package_name":"pan.xunlei.com","client_version":"1.92.62","captcha_sign":"1.4a4cdac3b4ad63f05bcbdc23fac1a766","timestamp":"1700000000000","user_id":"user42"}}"""
        assertEquals(expectedBody, captchaBodies.first())
        assertEquals("application/json", captchaContentTypes.first())
        assertEquals("application/json", captchaAccepts.first())

        assertEquals(1, savedCredentials.size)
        val updated = credsRef.get()!!
        assertEquals("captchaTokenNine", updated.captchaToken)
        assertEquals(1_700_003_600_000L, updated.captchaExpiresAt)
        assertEquals("xunleiAccessTokenOne", updated.accessToken)
        assertEquals("clientId123", updated.clientId)
        assertEquals("device123", updated.deviceId)
    }

    @Test
    fun captchaRefreshFailuresMapToAuthExpired() = runBlocking {
        error9Remaining.set(1)
        mode.set("captchaUrl")
        val urlError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(urlError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (urlError as DriverError).code)
        assertEquals(XunleiDriverOptions.AUTH_EXPIRED_MESSAGE, urlError.message)
        assertFalse(urlError.retryable)
        assertNoSecrets(urlError as DriverError)
        assertEquals(1, captchaBodies.size)

        error9Remaining.set(1)
        mode.set("captchaFail")
        val failError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(failError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (failError as DriverError).code)
        assertNoSecrets(failError as DriverError)

        error9Remaining.set(1)
        mode.set("captchaNoToken")
        val noTokenError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(noTokenError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (noTokenError as DriverError).code)

        mode.set("normal")
        val captchaCalls = captchaBodies.size
        credsRef.set(
            XunleiCredentials(
                accessToken = "xunleiAccessTokenOne",
                clientId = "clientId123",
                deviceId = null
            )
        )
        error9Remaining.set(1)
        val noDevice = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(noDevice is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (noDevice as DriverError).code)
        assertEquals(XunleiDriverOptions.AUTH_EXPIRED_MESSAGE, noDevice.message)
        assertEquals(captchaCalls, captchaBodies.size)
    }

    @Test
    fun mapsHttpAndBusinessErrorsWithoutLeakingSecrets() = runBlocking {
        mode.set("401")
        val http401 = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(http401 is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (http401 as DriverError).code)
        assertEquals(XunleiDriverOptions.AUTH_EXPIRED_MESSAGE, http401.message)
        assertNoSecrets(http401 as DriverError)

        mode.set("err16")
        val err16 = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(err16 is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (err16 as DriverError).code)

        mode.set("unauth")
        val unauth = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(unauth is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (unauth as DriverError).code)

        mode.set("403")
        val forbidden = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(forbidden is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (forbidden as DriverError).code)
        assertFalse(forbidden.retryable)
        assertTrue(forbidden.message.orEmpty().contains("无权限访问该迅雷云盘资源"))
        assertNoSecrets(forbidden as DriverError)

        mode.set("404")
        val notFound = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(notFound is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (notFound as DriverError).code)
        assertFalse(notFound.retryable)

        mode.set("429")
        val rateLimited = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(rateLimited is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (rateLimited as DriverError).code)
        assertTrue(rateLimited.retryable)

        mode.set("500")
        val upstream = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(upstream is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (upstream as DriverError).code)
        assertTrue(upstream.retryable)

        mode.set("invalidJson")
        val invalidJson = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(invalidJson is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (invalidJson as DriverError).code)
        assertTrue(invalidJson.retryable)

        mode.set("upstreamCode")
        val upstreamCode = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(upstreamCode is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (upstreamCode as DriverError).code)
        assertTrue(upstreamCode.retryable)
    }

    @Test
    fun logoutClearsCredentialsWhenCallbackProvided() = runBlocking {
        assertTrue(driver.logout())
        assertEquals(1, clearCalls)

        val base = server.url("/").toString().trimEnd('/')
        val noClear = XunleiDriver(
            XunleiDriverOptions(
                getCredentials = { credsRef.get() },
                saveCredentials = null,
                clearCredentials = null,
                httpClient = client,
                apiBaseUrl = base,
                captchaBaseUrl = base,
                allowCleartextTestHosts = true
            )
        )
        assertTrue(noClear.logout())
        assertEquals(1, clearCalls)
    }

    private companion object {
        val LIST_BODY = """
            {"files":[
              {"id":"f1","name":"movie.mkv","kind":"drive#file","size":"4567","modified_time":"2023-11-14T22:13:20Z","parent_id":"root1"},
              {"id":"d1","name":"docs","kind":"drive#folder","size":0,"modified_time":1700000000000,"parent_id":"root1"}
            ],"next_page_token":"pageToken2"}
        """.trimIndent()
    }
}
