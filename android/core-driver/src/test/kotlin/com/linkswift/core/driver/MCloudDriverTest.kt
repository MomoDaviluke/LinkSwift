package com.linkswift.core.driver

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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class MCloudDriverTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var driver: MCloudDriver
    private lateinit var mode: AtomicReference<String>
    private val listMethods = Collections.synchronizedList(mutableListOf<String>())
    private val listBodies = Collections.synchronizedList(mutableListOf<String>())
    private val listAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val listSigns = Collections.synchronizedList(mutableListOf<String?>())
    private val listContentTypes = Collections.synchronizedList(mutableListOf<String?>())
    private val listAccepts = Collections.synchronizedList(mutableListOf<String?>())
    private val listCallers = Collections.synchronizedList(mutableListOf<String?>())
    private val listDevices = Collections.synchronizedList(mutableListOf<String?>())
    private val listChannels = Collections.synchronizedList(mutableListOf<String?>())
    private val listClients = Collections.synchronizedList(mutableListOf<String?>())
    private val listVersions = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadMethods = Collections.synchronizedList(mutableListOf<String>())
    private val downloadBodies = Collections.synchronizedList(mutableListOf<String>())
    private val downloadAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadSigns = Collections.synchronizedList(mutableListOf<String?>())

    private val fixedNow = 1_700_000_000_000L
    private val signKey = "abcdefghijklmnop"
    private var cookieHeader = "authorization=mcloudAuthTokenOne; ORCHES-C-TOKEN=otherCookieValue"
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
        val base = server.url("/").toString().trimEnd('/')
        val host = server.url("/").host
        val options = MCloudDriverOptions(
            getCookieHeader = { cookieHeader },
            hasAuthCookies = { hasAuth },
            clearAuthCookies = { clearCalls++ },
            httpClient = client,
            apiBaseUrl = base,
            now = { fixedNow },
            signKeyProvider = { signKey },
            allowCleartextTestHosts = true,
            allowedDownloadHostSuffixes = listOf(host)
        )
        driver = MCloudDriver(options)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/hcy/file/list" -> {
                        val body = request.body.readUtf8()
                        listMethods.add(request.method.orEmpty())
                        listBodies.add(body)
                        listAuths.add(request.getHeader("Authorization"))
                        listSigns.add(request.getHeader("Mcloud-Sign"))
                        listContentTypes.add(request.getHeader("Content-Type"))
                        listAccepts.add(request.getHeader("Accept"))
                        listCallers.add(request.getHeader("Caller"))
                        listDevices.add(request.getHeader("CMS-DEVICE"))
                        listChannels.add(request.getHeader("Mcloud-Channel"))
                        listClients.add(request.getHeader("Mcloud-Client"))
                        listVersions.add(request.getHeader("Mcloud-Version"))
                        when (mode.get()) {
                            "401" -> MockResponse().setResponseCode(401)
                            "403" -> MockResponse().setResponseCode(403)
                            "429" -> MockResponse().setResponseCode(429)
                            "404" -> MockResponse().setResponseCode(404)
                            "500" -> MockResponse().setResponseCode(500)
                            "body401" -> jsonResponse("""{"code":401}""")
                            "successFalse" -> jsonResponse("""{"success":false}""")
                            "invalidJson" -> MockResponse().setResponseCode(200).setBody("oops")
                            else -> {
                                if (body.contains("\"pageCursor\":\"cursor2\"")) {
                                    jsonResponse("""{"success":true,"data":{"items":[],"nextPageCursor":""}}""")
                                } else {
                                    jsonResponse(LIST_BODY)
                                }
                            }
                        }
                    }
                    "/hcy/file/getDownloadUrl" -> {
                        val body = request.body.readUtf8()
                        downloadMethods.add(request.method.orEmpty())
                        downloadBodies.add(body)
                        downloadAuths.add(request.getHeader("Authorization"))
                        downloadSigns.add(request.getHeader("Mcloud-Sign"))
                        when (mode.get()) {
                            "dl401" -> jsonResponse("""{"code":401}""")
                            "dl403" -> MockResponse().setResponseCode(403)
                            "dlEmpty" -> jsonResponse("""{"success":true,"data":{}}""")
                            "dlUntrusted" -> jsonResponse(
                                """{"success":true,"data":{"url":"https://evil.example.com/a"}}"""
                            )
                            "dlCdn" -> jsonResponse(
                                """{"success":true,"data":{"cdnUrl":"${server.url("/cdn/a.pdf?cdn=1")}"}}"""
                            )
                            else -> jsonResponse(
                                """{"success":true,"data":{"url":"${server.url("/cdn/a.pdf?token=cdnSecret")}"}}"""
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
        panId = PanId.MCLOUD,
        driverId = "mcloud"
    )

    private fun assertNoSecrets(error: DriverError) {
        val message = error.message.orEmpty()
        assertFalse(message.contains("mcloudAuthTokenOne"))
        assertFalse(message.contains("otherCookieValue"))
        assertFalse(message.contains("cdnSecret"))
    }

    @Test
    fun checkAuthRequiresValidAuthorizationCookie() = runBlocking {
        val initial = driver.checkAuth()
        assertTrue(initial.authenticated)
        assertEquals("已登录移动云盘", initial.detail)

        cookieHeader = "authorization=; ORCHES-C-TOKEN=otherCookieValue"
        assertFalse(driver.checkAuth().authenticated)

        cookieHeader = "ORCHES-C-TOKEN=otherCookieValue"
        assertFalse(driver.checkAuth().authenticated)

        cookieHeader = "Authorization=mcloudMixedCaseToken"
        assertTrue(driver.checkAuth().authenticated)

        cookieHeader = "authorization=${"x".repeat(4097)}"
        assertFalse(driver.checkAuth().authenticated)

        cookieHeader = "authorization=mcloudBad\u0001Token"
        assertFalse(driver.checkAuth().authenticated)

        cookieHeader = "authorization=mcloudAuthTokenOne"
        hasAuth = false
        assertFalse(driver.checkAuth().authenticated)
        val status = driver.checkAuth()
        assertFalse(status.authenticated)
        assertEquals("移动云盘未登录，请先登录", status.detail)
    }

    @Test
    fun listDirPostsSignedBodyHeadersAndParsesPages() = runBlocking {
        val page = driver.listDir(null, null)
        assertEquals("mcloud", page.driverId)
        assertEquals("/", page.path)
        assertEquals("/", page.dirId)
        assertEquals(2, page.entries.size)
        assertTrue(page.entries[0].isDir)
        assertEquals("d1", page.entries[0].id)
        assertEquals("docs", page.entries[0].name)
        assertEquals("/docs", page.entries[0].path)
        assertEquals(0L, page.entries[0].sizeBytes)
        assertEquals(1_700_000_000_000L, page.entries[0].updatedAtEpochMs)
        assertEquals("/", page.entries[0].parentId)
        assertFalse(page.entries[1].isDir)
        assertEquals("f1", page.entries[1].id)
        assertEquals("a.pdf", page.entries[1].name)
        assertEquals("/a.pdf", page.entries[1].path)
        assertEquals(123L, page.entries[1].sizeBytes)
        assertEquals(1_700_000_000_000L, page.entries[1].updatedAtEpochMs)
        assertTrue(page.hasMore)
        assertEquals("cursor2", page.nextCursor)
        assertEquals(1, page.breadcrumbs.size)
        assertEquals("全部文件", page.breadcrumbs[0].label)
        assertEquals("/", page.breadcrumbs[0].path)
        assertEquals("/", page.breadcrumbs[0].dirId)

        assertEquals("POST", listMethods.first())
        assertEquals(
            """{"parentFileId":"/","pageInfo":{"pageSize":100,"pageCursor":""},"orderBy":"name","orderDirection":"ASC","imageThumbnailStyleList":[]}""",
            listBodies.first()
        )
        assertEquals("mcloudAuthTokenOne", listAuths.first())
        assertEquals(
            "2023-11-15 06:13:20,abcdefghijklmnop,F915E7B6DCE024051C8EE564ED70F5AD",
            listSigns.first()
        )
        assertEquals("application/json;charset=UTF-8", listContentTypes.first())
        assertEquals("application/json, text/plain, */*", listAccepts.first())
        assertEquals("web", listCallers.first())
        assertEquals("default", listDevices.first())
        assertEquals("1000101", listChannels.first())
        assertEquals("10701", listClients.first())
        assertEquals("7.14.0", listVersions.first())

        val second = driver.listDir("d1", "cursor2")
        assertEquals("d1", second.dirId)
        assertEquals("/d1", second.path)
        assertEquals(0, second.entries.size)
        assertFalse(second.hasMore)
        assertNull(second.nextCursor)
        assertEquals(2, second.breadcrumbs.size)
        assertEquals("d1", second.breadcrumbs[1].label)
        assertEquals("/d1", second.breadcrumbs[1].path)
        assertEquals("d1", second.breadcrumbs[1].dirId)
        assertEquals(
            """{"parentFileId":"d1","pageInfo":{"pageSize":100,"pageCursor":"cursor2"},"orderBy":"name","orderDirection":"ASC","imageThumbnailStyleList":[]}""",
            listBodies.last()
        )
        assertEquals(
            "2023-11-15 06:13:20,abcdefghijklmnop,F91D1678EF34E330A0177F5243A61BFA",
            listSigns.last()
        )
        assertNotEquals(listSigns.first(), listSigns.last())

        val bodyCount = listBodies.size
        for (badDir in listOf("../secret", "a\\b", "x".repeat(257))) {
            val error = runCatching { driver.listDir(badDir, null) }.exceptionOrNull()
            assertTrue(error is DriverError)
            assertEquals(DriverErrorCode.INVALID_INPUT, (error as DriverError).code)
            assertFalse(error.retryable)
        }
        assertEquals(bodyCount, listBodies.size)
    }

    @Test
    fun resolveDownloadUsesSignedPostAndNeverForwardsAuth() = runBlocking {
        val result = driver.resolveDownload(fileEntry("f1", "a.pdf", 123L))
        assertEquals(server.url("/cdn/a.pdf?token=cdnSecret").toString(), result.url)
        assertEquals("a.pdf", result.fileName)
        assertEquals(123L, result.sizeBytes)
        assertEquals(16, result.recommendedThreads)
        assertTrue(result.headers.isEmpty())
        assertTrue(result.mirrorUrls.isEmpty())
        assertNull(result.serverSpeedCapHint)

        assertEquals("POST", downloadMethods.first())
        assertEquals("""{"fileId":"f1"}""", downloadBodies.first())
        assertEquals("mcloudAuthTokenOne", downloadAuths.first())
        assertEquals(
            "2023-11-15 06:13:20,abcdefghijklmnop,B83876E513C625A1847DD0BA4CA73ADF",
            downloadSigns.first()
        )

        val requestCount = downloadBodies.size
        val folderError = runCatching {
            driver.resolveDownload(fileEntry("d1", "docs", 0L, isDir = true))
        }.exceptionOrNull()
        assertTrue(folderError is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folderError as DriverError).code)
        assertEquals(requestCount, downloadBodies.size)

        for (badId in listOf("a/b", "..", ".", "a\\b", "", "x".repeat(257))) {
            val error = runCatching { driver.resolveDownload(fileEntry(badId)) }.exceptionOrNull()
            assertTrue(error is DriverError)
            assertEquals(DriverErrorCode.INVALID_INPUT, (error as DriverError).code)
        }
        assertEquals(requestCount, downloadBodies.size)

        mode.set("dlCdn")
        val cdn = driver.resolveDownload(fileEntry("f1", "a.pdf", 123L))
        assertEquals(server.url("/cdn/a.pdf?cdn=1").toString(), cdn.url)
        assertEquals(123L, cdn.sizeBytes)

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
        mode.set("normal")
    }

    @Test
    fun mapsHttpAndBusinessErrorsWithoutLeakingSecrets() = runBlocking {
        mode.set("401")
        val http401 = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(http401 is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (http401 as DriverError).code)
        assertFalse(http401.retryable)
        assertTrue(http401.message.orEmpty().contains("登录已过期"))
        assertNoSecrets(http401)

        mode.set("body401")
        val body401 = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(body401 is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (body401 as DriverError).code)

        mode.set("403")
        val forbidden = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(forbidden is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (forbidden as DriverError).code)
        assertFalse(forbidden.retryable)
        assertTrue(forbidden.message.orEmpty().contains("无权限访问该移动云盘资源"))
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

        mode.set("500")
        val upstream = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(upstream is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (upstream as DriverError).code)
        assertTrue(upstream.retryable)

        mode.set("successFalse")
        val successFalse = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(successFalse is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (successFalse as DriverError).code)
        assertTrue(successFalse.retryable)

        mode.set("invalidJson")
        val invalidJson = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(invalidJson is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (invalidJson as DriverError).code)
        assertTrue(invalidJson.retryable)

        mode.set("dl401")
        val dl401 = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(dl401 is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (dl401 as DriverError).code)

        mode.set("dl403")
        val dl403 = runCatching { driver.resolveDownload(fileEntry("f1")) }.exceptionOrNull()
        assertTrue(dl403 is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (dl403 as DriverError).code)
        assertFalse(dl403.retryable)
        assertNoSecrets(dl403 as DriverError)

        mode.set("normal")
        val requestCount = listBodies.size
        cookieHeader = "ORCHES-C-TOKEN=otherCookieValue"
        val missing = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(missing is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (missing as DriverError).code)
        assertTrue(missing.message.orEmpty().contains("未登录"))
        assertEquals(requestCount, listBodies.size)

        cookieHeader = "authorization=mcloudAuthTokenOne"
        hasAuth = false
        val flagged = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(flagged is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (flagged as DriverError).code)
        assertEquals(requestCount, listBodies.size)
    }

    @Test
    fun logoutOnlySucceedsWhenClearCallbackProvided() = runBlocking {
        assertTrue(driver.logout())
        assertEquals(1, clearCalls)

        val base = server.url("/").toString().trimEnd('/')
        val noClear = MCloudDriver(
            MCloudDriverOptions(
                getCookieHeader = { cookieHeader },
                hasAuthCookies = { true },
                clearAuthCookies = null,
                httpClient = client,
                apiBaseUrl = base,
                allowCleartextTestHosts = true
            )
        )
        assertFalse(noClear.logout())
        assertEquals(1, clearCalls)
    }

    private companion object {
        val LIST_BODY = """
            {"success":true,
             "data":{
               "items":[
                 {"fileId":"f1","name":"a.pdf","type":"file","size":123,"updatedAt":1700000000000,"parentFileId":"/"},
                 {"fileId":"d1","name":"docs","type":"folder","size":0,"updateTime":"2023-11-14T22:13:20Z","parentFileId":"/"}
               ],
               "nextPageCursor":"cursor2"
             }}
        """.trimIndent()
    }
}
