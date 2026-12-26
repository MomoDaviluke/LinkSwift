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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class QuarkDriverTest {
    @get:Rule
    val temp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var driver: QuarkDriver
    private lateinit var mode: AtomicReference<String>
    private val tokenCalls = AtomicInteger(0)
    private val sortUrls = Collections.synchronizedList(mutableListOf<String>())
    private val sortCookies = Collections.synchronizedList(mutableListOf<String?>())
    private val sortUAs = Collections.synchronizedList(mutableListOf<String?>())
    private val sortReferers = Collections.synchronizedList(mutableListOf<String?>())
    private val socialBodies = Collections.synchronizedList(mutableListOf<String>())
    private val downloadBodies = Collections.synchronizedList(mutableListOf<String>())
    private val fixedNow = 1_700_000_000_000L
    private var cookieHeader = "__puus=quarkCookieSecret; __pus=quarkPusValue"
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
        val options = QuarkDriverOptions(
            getCookieHeader = { cookieHeader },
            hasAuthCookies = { hasAuth },
            clearAuthCookies = { clearCalls++ },
            httpClient = client,
            apiBaseUrl = base,
            socialBaseUrl = base,
            now = { fixedNow },
            allowCleartextTestHosts = true,
            allowedDownloadHostSuffixes = listOf(host),
            credentialHostSuffixes = listOf(host)
        )
        driver = QuarkDriver(options)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/1/clouddrive/file/sort" -> {
                        sortUrls.add(request.requestUrl.toString())
                        sortCookies.add(request.getHeader("Cookie"))
                        sortUAs.add(request.getHeader("User-Agent"))
                        sortReferers.add(request.getHeader("Referer"))
                        when (mode.get()) {
                            "401" -> MockResponse().setResponseCode(401)
                            "429" -> MockResponse().setResponseCode(429)
                            else -> jsonResponse(
                                """
                                {"status":200,"code":0,
                                 "data":{"list":[
                                   {"fid":"file1","file_name":"a.pdf","dir":false,"size":123,"updated_at":1700000000000,"pdir_fid":"0"},
                                   {"fid":"dir1","file_name":"docs","dir":true,"size":0,"updated_at":1700000000001,"pdir_fid":"0"}
                                 ]},
                                 "metadata":{"_total":150}}
                                """.trimIndent()
                            )
                        }
                    }
                    "/1/clouddrive/chat/conv/file/acquire_dl_token" -> {
                        tokenCalls.incrementAndGet()
                        socialBodies.add(request.body.readUtf8())
                        jsonResponse(
                            """{"status":200,"code":0,"data":{"token":"socialTokenSecret","expired_timestamp":${fixedNow / 1000 + 3600}}}"""
                        )
                    }
                    "/1/clouddrive/file/download" -> {
                        val body = request.body.readUtf8()
                        downloadBodies.add(body)
                        when (mode.get()) {
                            "download401" -> MockResponse().setResponseCode(401)
                            "empty" -> jsonResponse("""{"status":200,"code":0,"data":[]}""")
                            else -> {
                                val downloadUrl = if (body.contains("file2")) {
                                    server.url("/cdn/b.bin").toString()
                                } else {
                                    server.url("/cdn/a.pdf?sp=2048").toString()
                                }
                                val fid = if (body.contains("file2")) "file2" else "file1"
                                jsonResponse(
                                    """{"status":200,"code":0,"data":[{"fid":"$fid","file_name":"a.pdf","size":123,"download_url":"$downloadUrl"}]}"""
                                )
                            }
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

    private fun fileEntry(id: String, name: String = "a.pdf", isDir: Boolean = false) = DriveEntry(
        id = id,
        name = name,
        path = "/$name",
        isDir = isDir,
        panId = PanId.QUARK,
        driverId = "quark"
    )

    @Test
    fun checkAuthRequiresAuthFlagAndPuusCookie() = runBlocking {
        assertTrue(driver.checkAuth().authenticated)
        cookieHeader = "__pus=onlyPus"
        assertFalse(driver.checkAuth().authenticated)
        cookieHeader = "__puus=quarkCookieSecret"
        hasAuth = false
        assertFalse(driver.checkAuth().authenticated)
    }

    @Test
    fun listDirUsesDesktopEndpointHeadersPagingAndSortsDirsFirst() = runBlocking {
        val page = driver.listDir(null, null)
        assertEquals("quark", page.driverId)
        assertEquals("0", page.dirId)
        assertEquals(2, page.entries.size)
        assertTrue(page.entries[0].isDir)
        assertEquals("dir1", page.entries[0].id)
        assertEquals("docs", page.entries[0].name)
        assertEquals("file1", page.entries[1].id)
        assertEquals(123L, page.entries[1].sizeBytes)
        assertEquals(1700000000000L, page.entries[1].updatedAtEpochMs)
        assertEquals("全部文件", page.breadcrumbs.first().label)
        assertTrue(page.hasMore)
        assertEquals("2", page.nextCursor)

        val sortUrl = sortUrls.first()
        assertTrue(sortUrl.contains("pdir_fid=0"))
        assertTrue(sortUrl.contains("_page=1"))
        assertTrue(sortUrl.contains("_size=100"))
        assertTrue(sortUrl.contains("uc_param_str="))
        assertTrue(sortUrl.contains("_sort=file_type%3Aasc%2Cfile_name%3Aasc"))
        assertTrue(sortCookies.first().orEmpty().contains("__puus=quarkCookieSecret"))
        assertTrue(sortUAs.first().orEmpty().contains("QuarkPC/6.9.7.761"))
        assertEquals("https://pan.quark.cn/", sortReferers.first())

        val nested = driver.listDir("dir1", "2")
        assertEquals("dir1", nested.dirId)
        assertEquals(2, nested.breadcrumbs.size)
        assertTrue(sortUrls.last().contains("pdir_fid=dir1"))
        assertTrue(sortUrls.last().contains("_page=2"))
    }

    @Test
    fun resolveDownloadAcquiresSocialTokenCachesItAndDetectsSpCap() = runBlocking {
        val file = fileEntry("file1", "a.pdf")
        val result = driver.resolveDownload(file)
        assertTrue(result.url.contains("/cdn/a.pdf?sp=2048"))
        assertEquals("a.pdf", result.fileName)
        assertEquals(123L, result.sizeBytes)
        assertEquals(24, result.recommendedThreads)
        assertTrue(result.headers["User-Agent"].orEmpty().contains("QuarkPC"))
        assertEquals("https://pan.quark.cn/", result.headers["Referer"])
        assertEquals("__puus=quarkCookieSecret; __pus=quarkPusValue", result.headers["Cookie"])
        assertTrue(result.serverSpeedCapHint.orEmpty().contains("sp=2048"))
        assertTrue(result.serverSpeedCapHint.orEmpty().contains("疑似单流限速"))

        assertEquals(1, tokenCalls.get())
        assertTrue(socialBodies.first().contains("\"conversation_type\":3"))
        assertTrue(socialBodies.first().contains("\"conversation_id\":\"300000${fixedNow / 1000}\""))
        assertTrue(downloadBodies.first().contains("\"token\":\"socialTokenSecret\""))
        assertTrue(downloadBodies.first().contains("\"fids\":[\"file1\"]"))

        val second = driver.resolveDownload(file)
        assertEquals(1, tokenCalls.get())
        assertTrue(second.serverSpeedCapHint.orEmpty().contains("sp=2048"))

        val noSp = driver.resolveDownload(fileEntry("file2", "b.bin"))
        assertNull(noSp.serverSpeedCapHint)
        assertEquals(1, tokenCalls.get())
    }

    @Test
    fun rejectsFolderAndInvalidIdsAndMapsErrors() = runBlocking {
        val folderError = runCatching { driver.resolveDownload(fileEntry("dir1", "docs", isDir = true)) }.exceptionOrNull()
        assertTrue(folderError is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folderError as DriverError).code)

        val invalidId = runCatching { driver.resolveDownload(fileEntry("../bad")) }.exceptionOrNull()
        assertTrue(invalidId is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (invalidId as DriverError).code)

        driver.resolveDownload(fileEntry("file1"))
        assertEquals(1, tokenCalls.get())
        mode.set("401")
        val authError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(authError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (authError as DriverError).code)
        assertFalse(authError.message.orEmpty().contains("quarkCookieSecret"))
        mode.set("normal")
        driver.resolveDownload(fileEntry("file1"))
        assertEquals(2, tokenCalls.get())

        mode.set("empty")
        val notFound = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(notFound is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (notFound as DriverError).code)

        mode.set("429")
        val rateLimited = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(rateLimited is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (rateLimited as DriverError).code)
    }

    @Test
    fun downloadEndpointFailureClearsSocialTokenCache() = runBlocking {
        val file = fileEntry("file1")
        driver.resolveDownload(file)
        assertEquals(1, tokenCalls.get())
        mode.set("download401")
        val error = runCatching { driver.resolveDownload(file) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (error as DriverError).code)
        mode.set("normal")
        driver.resolveDownload(file)
        assertEquals(2, tokenCalls.get())
    }
}
