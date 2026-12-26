package com.linkswift.core.driver

import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.PanAccelerationPolicies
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

class GuangyaDriverTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var driver: GuangyaDriver
    private lateinit var mode: AtomicReference<String>
    private lateinit var credsRef: AtomicReference<GuangyaCredentials?>
    private val listMethods = Collections.synchronizedList(mutableListOf<String>())
    private val listBodies = Collections.synchronizedList(mutableListOf<String>())
    private val listAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val listCaptchaHeaders = Collections.synchronizedList(mutableListOf<String?>())
    private val listDeviceHeaders = Collections.synchronizedList(mutableListOf<String?>())
    private val listContentTypes = Collections.synchronizedList(mutableListOf<String?>())
    private val listAccepts = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadMethods = Collections.synchronizedList(mutableListOf<String>())
    private val downloadBodies = Collections.synchronizedList(mutableListOf<String>())
    private val downloadAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadCaptchaHeaders = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadDeviceHeaders = Collections.synchronizedList(mutableListOf<String?>())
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
        credsRef = AtomicReference(
            GuangyaCredentials(
                accessToken = "guangyaAccessTokenOne",
                tokenType = "Bearer",
                captchaToken = "captchaTokenG1",
                deviceId = "deviceG1"
            )
        )
        val base = server.url("/").toString().trimEnd('/')
        val host = server.url("/").host
        val options = GuangyaDriverOptions(
            getCredentials = { credsRef.get() },
            clearCredentials = { clearCalls++ },
            httpClient = client,
            apiBaseUrl = base,
            allowCleartextTestHosts = true,
            allowedDownloadHostSuffixes = listOf(host)
        )
        driver = GuangyaDriver(options)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/nd.bizuserres.s/v1/get_res_list" -> {
                        val body = request.body.readUtf8()
                        listMethods.add(request.method.orEmpty())
                        listBodies.add(body)
                        listAuths.add(request.getHeader("Authorization"))
                        listCaptchaHeaders.add(request.getHeader("X-Captcha-Token"))
                        listDeviceHeaders.add(request.getHeader("X-Device-Id"))
                        listContentTypes.add(request.getHeader("Content-Type"))
                        listAccepts.add(request.getHeader("Accept"))
                        when (mode.get()) {
                            "401" -> MockResponse().setResponseCode(401)
                            "403" -> MockResponse().setResponseCode(403)
                            "404" -> MockResponse().setResponseCode(404)
                            "429" -> MockResponse().setResponseCode(429)
                            "500" -> MockResponse().setResponseCode(500)
                            "invalidJson" -> MockResponse().setResponseCode(200).setBody("x")
                            "code9" -> jsonResponse("""{"code":9}""")
                            "code401" -> jsonResponse("""{"code":401}""")
                            "code254" -> jsonResponse("""{"code":254}""")
                            "code103" -> jsonResponse("""{"code":103}""")
                            "code500b" -> jsonResponse("""{"code":500}""")
                            "code200" -> jsonResponse(LIST_BODY.replace("\"code\":0", "\"code\":200"))
                            "itemsFallback" -> jsonResponse(ITEMS_FALLBACK_BODY)
                            else -> {
                                if (body.contains("\"pageNum\":2")) {
                                    jsonResponse("""{"code":0,"data":{"list":[],"total":150}}""")
                                } else {
                                    jsonResponse(LIST_BODY)
                                }
                            }
                        }
                    }
                    "/nd.bizuserres.s/v1/get_res_download_url" -> {
                        val body = request.body.readUtf8()
                        downloadMethods.add(request.method.orEmpty())
                        downloadBodies.add(body)
                        downloadAuths.add(request.getHeader("Authorization"))
                        downloadCaptchaHeaders.add(request.getHeader("X-Captcha-Token"))
                        downloadDeviceHeaders.add(request.getHeader("X-Device-Id"))
                        when (mode.get()) {
                            "dl401" -> MockResponse().setResponseCode(401)
                            "dlEmpty" -> jsonResponse("""{"code":0,"data":{}}""")
                            "dlSigned" -> jsonResponse(
                                """{"code":0,"data":{"signedURL":"${server.url("/cdn/signed.pdf?sign=1")}"}}"""
                            )
                            "dlUntrusted" -> jsonResponse(
                                """{"code":0,"data":{"downloadUrl":"https://evil.example.com/file"}}"""
                            )
                            "dlCode254" -> jsonResponse("""{"code":254}""")
                            "dlNoSize" -> jsonResponse(
                                """{"code":0,"data":{"url":"${server.url("/cdn/a.pdf")}"}}"""
                            )
                            else -> jsonResponse(
                                """{"code":0,"data":{"downloadUrl":"${server.url("/cdn/a.pdf?token=cdnSecret")}","size":"789"}}"""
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

    private fun fileEntry(
        id: String,
        name: String = "a.pdf",
        sizeBytes: Long = 0L,
        isDir: Boolean = false
    ) = DriveEntry(
        id = id,
        name = name,
        path = "/$name",
        isDir = isDir,
        sizeBytes = sizeBytes,
        panId = PanId.GUANGYA,
        driverId = "guangya"
    )

    private fun assertNoSecrets(error: DriverError) {
        val message = error.message.orEmpty()
        assertFalse(message.contains("guangyaAccessTokenOne"))
        assertFalse(message.contains("captchaTokenG1"))
        assertFalse(message.contains("cdnSecret"))
    }

    @Test
    fun checkAuthValidatesAccessToken() = runBlocking {
        val initial = driver.checkAuth()
        assertTrue(initial.authenticated)
        assertEquals("已登录光鸭云盘", initial.detail)

        credsRef.set(null)
        assertFalse(driver.checkAuth().authenticated)

        credsRef.set(GuangyaCredentials(accessToken = "  "))
        assertFalse(driver.checkAuth().authenticated)

        credsRef.set(GuangyaCredentials(accessToken = "x".repeat(4097)))
        assertFalse(driver.checkAuth().authenticated)

        credsRef.set(GuangyaCredentials(accessToken = "bad\u0001token"))
        assertFalse(driver.checkAuth().authenticated)

        credsRef.set(GuangyaCredentials(accessToken = "guangyaAccessTokenOne"))
        val valid = driver.checkAuth()
        assertTrue(valid.authenticated)
        assertEquals("已登录光鸭云盘", valid.detail)
    }

    @Test
    fun listDirPostsCredentialsAndParsesPagination() = runBlocking {
        val page = driver.listDir(null, null)
        assertEquals("guangya", page.driverId)
        assertEquals("/", page.path)
        assertEquals("0", page.dirId)
        assertEquals(2, page.entries.size)
        assertTrue(page.entries[0].isDir)
        assertEquals("d1", page.entries[0].id)
        assertEquals("docs", page.entries[0].name)
        assertEquals("/docs", page.entries[0].path)
        assertEquals(0L, page.entries[0].sizeBytes)
        assertEquals(1_700_000_000_000L, page.entries[0].updatedAtEpochMs)
        assertEquals("0", page.entries[0].parentId)
        assertFalse(page.entries[1].isDir)
        assertEquals("f1", page.entries[1].id)
        assertEquals("a.pdf", page.entries[1].name)
        assertEquals("/a.pdf", page.entries[1].path)
        assertEquals(123L, page.entries[1].sizeBytes)
        assertEquals(1_700_000_000_000L, page.entries[1].updatedAtEpochMs)
        assertTrue(page.hasMore)
        assertEquals("2", page.nextCursor)
        assertEquals(1, page.breadcrumbs.size)
        assertEquals("全部文件", page.breadcrumbs[0].label)
        assertEquals("/", page.breadcrumbs[0].path)
        assertEquals("0", page.breadcrumbs[0].dirId)

        assertEquals("POST", listMethods.first())
        assertEquals("""{"parentId":"0","pageNum":1,"pageSize":100}""", listBodies.first())
        assertEquals("Bearer guangyaAccessTokenOne", listAuths.first())
        assertEquals("captchaTokenG1", listCaptchaHeaders.first())
        assertEquals("deviceG1", listDeviceHeaders.first())
        assertEquals("application/json", listContentTypes.first())
        assertEquals("application/json", listAccepts.first())

        val second = driver.listDir("d1", "2")
        assertEquals("d1", second.dirId)
        assertEquals("/d1", second.path)
        assertEquals(0, second.entries.size)
        assertFalse(second.hasMore)
        assertNull(second.nextCursor)
        assertEquals(2, second.breadcrumbs.size)
        assertEquals("d1", second.breadcrumbs[1].label)
        assertEquals("/d1", second.breadcrumbs[1].path)
        assertEquals("d1", second.breadcrumbs[1].dirId)
        assertEquals("""{"parentId":"d1","pageNum":2,"pageSize":100}""", listBodies.last())

        val requestCount = listBodies.size
        for (badDir in listOf("../x", "bad/id", "x".repeat(65))) {
            val error = runCatching { driver.listDir(badDir, null) }.exceptionOrNull()
            assertTrue(error is DriverError)
            assertEquals(DriverErrorCode.INVALID_INPUT, (error as DriverError).code)
            assertFalse(error.retryable)
        }
        assertEquals(requestCount, listBodies.size)

        mode.set("code200")
        val code200 = driver.listDir(null, null)
        assertEquals(2, code200.entries.size)

        mode.set("itemsFallback")
        val fallback = driver.listDir("0", "not-a-number")
        assertEquals(1, fallback.entries.size)
        assertEquals("8", fallback.entries[0].id)
        assertEquals("num.bin", fallback.entries[0].name)
        assertEquals(55L, fallback.entries[0].sizeBytes)
        assertEquals(1_700_000_000_000L, fallback.entries[0].updatedAtEpochMs)
        assertEquals("0", fallback.entries[0].parentId)
        assertFalse(fallback.hasMore)
        assertNull(fallback.nextCursor)
        assertEquals("""{"parentId":"0","pageNum":1,"pageSize":100}""", listBodies.last())
        mode.set("normal")
    }

    @Test
    fun resolveDownloadFallsBackToSignedUrlAndSetsUserAgent() = runBlocking {
        val result = driver.resolveDownload(fileEntry("f1", "a.pdf", 123L))
        assertEquals(server.url("/cdn/a.pdf?token=cdnSecret").toString(), result.url)
        assertEquals("a.pdf", result.fileName)
        assertEquals(789L, result.sizeBytes)
        assertEquals(16, result.recommendedThreads)
        assertNull(result.serverSpeedCapHint)
        assertTrue(result.mirrorUrls.isEmpty())
        assertEquals(
            mapOf("User-Agent" to PanAccelerationPolicies.GUANGYA_DOWNLOAD_UA),
            result.headers
        )
        assertFalse(result.headers.containsKey("Authorization"))
        assertFalse(result.headers.containsKey("Cookie"))

        assertEquals("POST", downloadMethods.first())
        assertEquals("""{"fileId":"f1"}""", downloadBodies.first())
        assertEquals("Bearer guangyaAccessTokenOne", downloadAuths.first())
        assertEquals("captchaTokenG1", downloadCaptchaHeaders.first())
        assertEquals("deviceG1", downloadDeviceHeaders.first())

        val requestCount = downloadBodies.size
        val folderError = runCatching {
            driver.resolveDownload(fileEntry("d1", "docs", 0L, isDir = true))
        }.exceptionOrNull()
        assertTrue(folderError is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folderError as DriverError).code)
        assertEquals(requestCount, downloadBodies.size)

        for (badId in listOf("a/b", "", "x".repeat(65))) {
            val error = runCatching { driver.resolveDownload(fileEntry(badId)) }.exceptionOrNull()
            assertTrue(error is DriverError)
            assertEquals(DriverErrorCode.INVALID_INPUT, (error as DriverError).code)
        }
        assertEquals(requestCount, downloadBodies.size)

        mode.set("dlSigned")
        val signed = driver.resolveDownload(fileEntry("f1"))
        assertEquals(server.url("/cdn/signed.pdf?sign=1").toString(), signed.url)

        mode.set("dlNoSize")
        val noSize = driver.resolveDownload(fileEntry("f1", "a.pdf", 321L))
        assertEquals(server.url("/cdn/a.pdf").toString(), noSize.url)
        assertEquals(321L, noSize.sizeBytes)

        mode.set("dlEmpty")
        val empty = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(empty is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (empty as DriverError).code)
        assertFalse(empty.retryable)
        assertNoSecrets(empty)

        mode.set("dlUntrusted")
        val untrusted = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(untrusted is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (untrusted as DriverError).code)
        assertFalse(untrusted.retryable)
        assertNoSecrets(untrusted)

        mode.set("dlCode254")
        val memberLimit = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(memberLimit is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (memberLimit as DriverError).code)
        assertFalse(memberLimit.retryable)
        assertTrue(memberLimit.message.orEmpty().contains("非会员"))

        mode.set("dl401")
        val auth = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(auth is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (auth as DriverError).code)
        assertTrue(auth.message.orEmpty().contains("人机校验"))
        assertNoSecrets(auth as DriverError)
        mode.set("normal")
    }

    @Test
    fun mapsBusinessCodesAndHttpErrorsWithoutLeakingSecrets() = runBlocking {
        mode.set("401")
        val http401 = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(http401 is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (http401 as DriverError).code)
        assertFalse(http401.retryable)
        assertTrue(http401.message.orEmpty().contains("人机校验"))
        assertNoSecrets(http401 as DriverError)

        mode.set("code9")
        val code9 = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(code9 is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (code9 as DriverError).code)
        assertFalse(code9.retryable)

        mode.set("code401")
        val code401 = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(code401 is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (code401 as DriverError).code)

        mode.set("code254")
        val code254 = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(code254 is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (code254 as DriverError).code)
        assertFalse(code254.retryable)
        assertTrue(code254.message.orEmpty().contains("非会员"))

        mode.set("code103")
        val code103 = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(code103 is DriverError)
        assertEquals(DriverErrorCode.NETWORK, (code103 as DriverError).code)
        assertTrue(code103.retryable)
        assertTrue(code103.message.orEmpty().contains("超时"))

        mode.set("403")
        val forbidden = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(forbidden is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (forbidden as DriverError).code)
        assertFalse(forbidden.retryable)
        assertTrue(forbidden.message.orEmpty().contains("无权限访问该光鸭云盘资源"))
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

        mode.set("code500b")
        val bodyUpstream = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(bodyUpstream is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (bodyUpstream as DriverError).code)
        assertTrue(bodyUpstream.retryable)

        mode.set("invalidJson")
        val invalidJson = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(invalidJson is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (invalidJson as DriverError).code)
        assertTrue(invalidJson.retryable)

        mode.set("normal")
        val requestCount = listBodies.size
        credsRef.set(null)
        val missing = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(missing is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (missing as DriverError).code)
        assertTrue(missing.message.orEmpty().contains("未登录"))
        assertEquals(requestCount, listBodies.size)

        credsRef.set(
            GuangyaCredentials(
                accessToken = "guangyaAccessTokenTwo",
                tokenType = null,
                captchaToken = null,
                deviceId = null
            )
        )
        val bare = driver.listDir(null, null)
        assertEquals(2, bare.entries.size)
        assertEquals("Bearer guangyaAccessTokenTwo", listAuths.last())
        assertNull(listCaptchaHeaders.last())
        assertNull(listDeviceHeaders.last())
    }

    @Test
    fun logoutClearsCredentialsWhenCallbackProvided() = runBlocking {
        assertTrue(driver.logout())
        assertEquals(1, clearCalls)

        val base = server.url("/").toString().trimEnd('/')
        val noClear = GuangyaDriver(
            GuangyaDriverOptions(
                getCredentials = { credsRef.get() },
                clearCredentials = null,
                httpClient = client,
                apiBaseUrl = base,
                allowCleartextTestHosts = true
            )
        )
        assertTrue(noClear.logout())
        assertEquals(1, clearCalls)
    }

    private companion object {
        val LIST_BODY = """
            {"code":0,
             "data":{
               "list":[
                 {"fileId":"f1","fileName":"a.pdf","size":123,"isDir":false,"updateTime":1700000000000,"parentId":"0"},
                 {"fileId":"d1","fileName":"docs","isDir":true,"size":999,"updateTime":"1700000000","parentId":"0"}
               ],
               "total":150
             }}
        """.trimIndent()

        val ITEMS_FALLBACK_BODY = """
            {"code":0,
             "data":{
               "items":[
                 {"id":8,"name":"num.bin","fileSize":"55","updateTime":1700000000,"parentId":0}
               ],
               "hasMore":false
             }}
        """.trimIndent()
    }
}
