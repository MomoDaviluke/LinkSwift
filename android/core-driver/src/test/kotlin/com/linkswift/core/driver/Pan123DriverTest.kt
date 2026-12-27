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
import java.util.Base64
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class Pan123DriverTest {
    @Test fun rejectsNonCanonicalLocalAddresses() {
        for (host in listOf("127.1", "2130706433", "100.64.1.2", "[::ffff:127.0.0.1]")) {
            assertTrue(host, UrlGuard.isDisallowedHostname(host))
        }
    }
    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var driver: Pan123Driver
    private lateinit var credsRef: AtomicReference<Pan123Credentials?>
    private lateinit var mode: AtomicReference<String>
    private var clearCalls = 0
    private var cookieHeader = ""
    private val listUrls = Collections.synchronizedList(mutableListOf<String>())
    private val listAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val listPlatforms = Collections.synchronizedList(mutableListOf<String?>())
    private val listAppVersions = Collections.synchronizedList(mutableListOf<String?>())
    private val listLoginUuids = Collections.synchronizedList(mutableListOf<String?>())
    private val listUAs = Collections.synchronizedList(mutableListOf<String?>())
    private val listCookies = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadBodies = Collections.synchronizedList(mutableListOf<String>())
    private val downloadAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadContentTypes = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadPlatforms = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadLoginUuids = Collections.synchronizedList(mutableListOf<String?>())

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()
        credsRef = AtomicReference(Pan123Credentials("pan123TokenSecret", "login-uuid-1"))
        mode = AtomicReference("normal")
        cookieHeader = ""
        val base = server.url("/").toString().trimEnd('/')
        val host = server.url("/").host
        driver = Pan123Driver(
            Pan123DriverOptions(
                getCredentials = { credsRef.get() },
                clearCredentials = {
                    clearCalls++
                    credsRef.set(null)
                },
                getCookieHeader = { cookieHeader },
                httpClient = client,
                listBaseUrl = base,
                apiBaseUrl = base,
                allowCleartextTestHosts = true,
                allowedDownloadHostSuffixes = listOf(host, "123pan.com")
            )
        )
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/b/api/file/list/new" -> {
                        listUrls.add(request.requestUrl.toString())
                        listAuths.add(request.getHeader("Authorization"))
                        listPlatforms.add(request.getHeader("Platform"))
                        listAppVersions.add(request.getHeader("App-Version"))
                        listLoginUuids.add(request.getHeader("LoginUuid"))
                        listUAs.add(request.getHeader("User-Agent"))
                        listCookies.add(request.getHeader("Cookie"))
                        when (mode.get()) {
                            "401" -> MockResponse().setResponseCode(401)
                            "403" -> MockResponse().setResponseCode(403)
                            "404" -> MockResponse().setResponseCode(404)
                            "429" -> MockResponse().setResponseCode(429)
                            "500" -> MockResponse().setResponseCode(500)
                            "code5112" -> jsonResponse("""{"code":5112}""")
                            "code5113" -> jsonResponse("""{"code":5113}""")
                            "code9999" -> jsonResponse("""{"code":9999}""")
                            "invalidJson" -> MockResponse().setResponseCode(200).setBody("oops")
                            "noNext" -> jsonResponse(
                                """
                                {"code":0,"data":{"InfoList":[
                                  {"FileId":1001,"FileName":"movie.mp4","Type":0,"Size":4567,"UpdateAt":1700000000,"ParentFileId":0}
                                ]}}
                                """.trimIndent()
                            )
                            else -> jsonResponse(
                                """
                                {"code":0,"data":{"InfoList":[
                                  {"FileId":1001,"FileName":"movie.mp4","Type":0,"Size":4567,"UpdateAt":1700000000,"ParentFileId":0,"Etag":"etag1","S3KeyFlag":"s3key1"},
                                  {"FileId":1002,"FileName":"docs","Type":1,"Size":0,"UpdateAt":1700000001,"ParentFileId":0}
                                ],"Next":"25"}}
                                """.trimIndent()
                            )
                        }
                    }
                    "/api/v2/file/download_info" -> {
                        downloadBodies.add(request.body.readUtf8())
                        downloadAuths.add(request.getHeader("Authorization"))
                        downloadContentTypes.add(request.getHeader("Content-Type"))
                        downloadPlatforms.add(request.getHeader("Platform"))
                        downloadLoginUuids.add(request.getHeader("LoginUuid"))
                        val decodedParams = Base64.getUrlEncoder().withoutPadding()
                            .encodeToString("https://cdn.123pan.com/decoded/real.bin".toByteArray(Charsets.UTF_8))
                        when (mode.get()) {
                            "download401" -> MockResponse().setResponseCode(401)
                            "download403" -> MockResponse().setResponseCode(403)
                            "download404" -> MockResponse().setResponseCode(404)
                            "download429" -> MockResponse().setResponseCode(429)
                            "downloadEmpty" -> jsonResponse("""{"code":0,"data":{}}""")
                            "downloadCode5113" -> jsonResponse("""{"code":5113}""")
                            "downloadInvalidJson" -> MockResponse().setResponseCode(200).setBody("oops")
                            "params" -> jsonResponse(
                                """{"code":0,"data":{"DownloadUrl":"${server.url("/cdn/raw.bin")}?params=$decodedParams"}}"""
                            )
                            "dispatch" -> jsonResponse(
                                """{"code":0,"data":{"dispatchList":[{"prefix":"https://cdn.123pan.com/"}],"downloadPath":"file/abc.bin"}}"""
                            )
                            else -> jsonResponse(
                                """{"code":0,"data":{"DownloadUrl":"${server.url("/cdn/movie.mp4")}"}}"""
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
        name: String = "movie.mp4",
        isDir: Boolean = false,
        sizeBytes: Long = 0L
    ) = DriveEntry(
        id = id,
        name = name,
        path = "/$name",
        isDir = isDir,
        sizeBytes = sizeBytes,
        panId = PanId.PAN123,
        driverId = "pan123"
    )

    @Test
    fun checkAuthAndLogoutUseInjectedCredentials() = runBlocking {
        assertEquals("pan123", driver.id)
        assertEquals(PanId.PAN123, driver.panId)
        assertEquals("123 云盘", driver.displayName)
        assertTrue(driver.capabilities.browse)
        assertTrue(driver.capabilities.directDownload)
        assertFalse(driver.capabilities.search)
        assertFalse(driver.capabilities.shareResolve)
        assertEquals(AuthKind.OAUTH, driver.capabilities.authKind)

        assertTrue(driver.checkAuth().authenticated)
        credsRef.set(Pan123Credentials("   "))
        assertFalse(driver.checkAuth().authenticated)
        credsRef.set(null)
        assertFalse(driver.checkAuth().authenticated)
        credsRef.set(Pan123Credentials("pan123TokenSecret", "login-uuid-1"))
        assertTrue(driver.logout())
        assertEquals(1, clearCalls)
        assertNull(credsRef.get())
        assertFalse(driver.checkAuth().authenticated)
        val error = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (error as DriverError).code)
    }

    @Test
    fun listDirUsesDesktopHeadersQueryAndParsesEntries() = runBlocking {
        val page = driver.listDir(null, null)
        assertEquals("pan123", page.driverId)
        assertTrue(page.entries.isNotEmpty() && page.entries.all { it.driverId == "pan123" })
        assertEquals("0", page.dirId)
        assertEquals("/", page.path)
        assertEquals(2, page.entries.size)
        assertTrue(page.entries[0].isDir)
        assertEquals("1002", page.entries[0].id)
        assertEquals("docs", page.entries[0].name)
        assertEquals("1001", page.entries[1].id)
        assertEquals("movie.mp4", page.entries[1].name)
        assertEquals(4567L, page.entries[1].sizeBytes)
        assertEquals(1700000000000L, page.entries[1].updatedAtEpochMs)
        assertEquals("0", page.entries[1].parentId)
        assertEquals("全部文件", page.breadcrumbs.first().label)
        assertTrue(page.hasMore)
        assertEquals("2:25", page.nextCursor)

        assertEquals("Bearer pan123TokenSecret", listAuths.first())
        assertEquals("web", listPlatforms.first())
        assertEquals("323", listAppVersions.first())
        assertEquals("login-uuid-1", listLoginUuids.first())
        assertTrue(listUAs.first().orEmpty().contains("Chrome/126.0.0.0"))
        assertNull(listCookies.first())

        val url = listUrls.first()
        assertTrue(url.contains("driveId=0"))
        assertTrue(url.contains("limit=100"))
        assertTrue(url.contains("next=0"))
        assertTrue(url.contains("orderBy=file_name"))
        assertTrue(url.contains("orderDirection=asc"))
        assertTrue(url.contains("parentFileId=0"))
        assertTrue(url.contains("trashed=false"))
        assertTrue(url.contains("SearchData="))
        assertTrue(url.contains("Page=1"))
        assertTrue(url.contains("OnlyLookAbnormalFile=0"))

        val nested = driver.listDir("123", "2")
        assertEquals("123", nested.dirId)
        assertEquals("/123", nested.path)
        assertEquals(2, nested.breadcrumbs.size)
        assertEquals("当前目录", nested.breadcrumbs[1].label)
        assertTrue(listUrls.last().contains("parentFileId=123"))
        assertTrue(listUrls.last().contains("Page=2"))
        assertTrue(listUrls.last().contains("next=0"))

        val nextPage = driver.listDir("123", page.nextCursor)
        assertTrue(listUrls.last().contains("parentFileId=123"))
        assertTrue(listUrls.last().contains("Page=2"))
        assertTrue(listUrls.last().contains("next=25"))
        assertEquals("3:25", nextPage.nextCursor)

        mode.set("noNext")
        val noNext = driver.listDir(null, null)
        assertFalse(noNext.hasMore)
        assertNull(noNext.nextCursor)

        val invalid = runCatching { driver.listDir("abc", null) }.exceptionOrNull()
        assertTrue(invalid is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (invalid as DriverError).code)
    }

    @Test
    fun resolveDownloadRewritesBase64ParamsAndUsesCachedMeta() = runBlocking {
        driver.listDir(null, null)
        val result = driver.resolveDownload(fileEntry("1001"))
        assertEquals(server.url("/cdn/movie.mp4").toString(), result.url)
        assertEquals("movie.mp4", result.fileName)
        assertEquals(4567L, result.sizeBytes)
        assertEquals(16, result.recommendedThreads)
        assertTrue(result.headers.isEmpty())

        val body = downloadBodies.first()
        assertTrue(body.contains("\"driveId\":0"))
        assertTrue(body.contains("\"etag\":\"etag1\""))
        assertTrue(body.contains("\"fileId\":1001"))
        assertTrue(body.contains("\"s3keyFlag\":\"s3key1\""))
        assertTrue(body.contains("\"type\":0"))
        assertTrue(body.contains("\"fileName\":\"movie.mp4\""))
        assertTrue(body.contains("\"size\":4567"))
        assertEquals("Bearer pan123TokenSecret", downloadAuths.first())
        assertEquals("application/json; charset=UTF-8", downloadContentTypes.first())
        assertEquals("web", downloadPlatforms.first())
        assertEquals("login-uuid-1", downloadLoginUuids.first())

        mode.set("params")
        val decoded = driver.resolveDownload(fileEntry("1001"))
        assertEquals("https://cdn.123pan.com/decoded/real.bin", decoded.url)

        mode.set("dispatch")
        val dispatched = driver.resolveDownload(fileEntry("1001"))
        assertEquals("https://cdn.123pan.com/file/abc.bin", dispatched.url)

        mode.set("normal")
        val fresh = driver.resolveDownload(fileEntry("2001", "fresh.bin", sizeBytes = 99L))
        assertEquals("fresh.bin", fresh.fileName)
        assertEquals(99L, fresh.sizeBytes)
        val freshBody = downloadBodies.last()
        assertTrue(freshBody.contains("\"fileId\":2001"))
        assertTrue(freshBody.contains("\"etag\":\"\""))
        assertTrue(freshBody.contains("\"s3keyFlag\":\"\""))
        assertTrue(freshBody.contains("\"type\":0"))
        assertTrue(freshBody.contains("\"fileName\":\"fresh.bin\""))
        assertTrue(freshBody.contains("\"size\":99"))

        val folder = runCatching { driver.resolveDownload(fileEntry("1002", "docs", isDir = true)) }.exceptionOrNull()
        assertTrue(folder is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folder as DriverError).code)

        val invalidId = runCatching { driver.resolveDownload(fileEntry("abc")) }.exceptionOrNull()
        assertTrue(invalidId is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (invalidId as DriverError).code)
    }

    @Test
    fun sendsSanitizedCookieHeaderWhenCallbackProvidesIt() = runBlocking {
        cookieHeader = "phpdisk_info=pan123CookieSecret"
        driver.listDir(null, null)
        assertEquals("phpdisk_info=pan123CookieSecret", listCookies.first())

        cookieHeader = "bad\u0001value"
        driver.listDir(null, null)
        assertNull(listCookies.last())
    }

    @Test
    fun maps401403429AndBusinessCodesWithoutLeakingToken() = runBlocking {
        mode.set("401")
        val authError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(authError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (authError as DriverError).code)
        assertFalse(authError.message.orEmpty().contains("pan123TokenSecret"))

        mode.set("code5112")
        val codeAuth = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(codeAuth is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (codeAuth as DriverError).code)

        mode.set("code5113")
        val traffic = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(traffic is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (traffic as DriverError).code)
        assertFalse((traffic as DriverError).retryable)
        assertTrue(traffic.message.orEmpty().contains("流量"))

        mode.set("403")
        val forbidden = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(forbidden is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (forbidden as DriverError).code)
        assertFalse((forbidden as DriverError).retryable)

        mode.set("429")
        val rateLimited = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(rateLimited is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (rateLimited as DriverError).code)
        assertTrue((rateLimited as DriverError).retryable)

        mode.set("404")
        val notFound = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(notFound is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (notFound as DriverError).code)

        mode.set("500")
        val upstream = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(upstream is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (upstream as DriverError).code)
        assertTrue((upstream as DriverError).retryable)

        mode.set("code9999")
        val badCode = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(badCode is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (badCode as DriverError).code)
        assertTrue((badCode as DriverError).retryable)

        mode.set("invalidJson")
        val invalidJson = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(invalidJson is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (invalidJson as DriverError).code)
        assertTrue((invalidJson as DriverError).retryable)
    }

    @Test
    fun mapsDownloadEndpointFailures() = runBlocking {
        mode.set("downloadEmpty")
        val empty = runCatching { driver.resolveDownload(fileEntry("1001")) }.exceptionOrNull()
        assertTrue(empty is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (empty as DriverError).code)

        mode.set("download401")
        val authError = runCatching { driver.resolveDownload(fileEntry("1001")) }.exceptionOrNull()
        assertTrue(authError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (authError as DriverError).code)
        assertFalse(authError.message.orEmpty().contains("pan123TokenSecret"))

        mode.set("downloadCode5113")
        val traffic = runCatching { driver.resolveDownload(fileEntry("1001")) }.exceptionOrNull()
        assertTrue(traffic is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (traffic as DriverError).code)
        assertFalse((traffic as DriverError).retryable)

        mode.set("download403")
        val forbidden = runCatching { driver.resolveDownload(fileEntry("1001")) }.exceptionOrNull()
        assertTrue(forbidden is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (forbidden as DriverError).code)
        assertFalse((forbidden as DriverError).retryable)

        mode.set("download429")
        val rateLimited = runCatching { driver.resolveDownload(fileEntry("1001")) }.exceptionOrNull()
        assertTrue(rateLimited is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (rateLimited as DriverError).code)
        assertTrue((rateLimited as DriverError).retryable)

        mode.set("download404")
        val notFound = runCatching { driver.resolveDownload(fileEntry("1001")) }.exceptionOrNull()
        assertTrue(notFound is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (notFound as DriverError).code)

        mode.set("downloadInvalidJson")
        val invalidJson = runCatching { driver.resolveDownload(fileEntry("1001")) }.exceptionOrNull()
        assertTrue(invalidJson is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (invalidJson as DriverError).code)
        assertTrue((invalidJson as DriverError).retryable)
    }
}
