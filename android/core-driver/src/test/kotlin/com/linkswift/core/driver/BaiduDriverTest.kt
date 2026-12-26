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
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class BaiduDriverTest {
    @get:Rule
    val temp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var driver: BaiduDriver
    private lateinit var tokenRef: AtomicReference<String>
    private lateinit var mode: AtomicReference<String>
    private val expiredTokens = Collections.synchronizedList(mutableListOf<String>())
    private val listUrls = Collections.synchronizedList(mutableListOf<String>())
    private val listUAs = Collections.synchronizedList(mutableListOf<String?>())
    private val mediaUrls = Collections.synchronizedList(mutableListOf<String>())

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()
        tokenRef = AtomicReference("baiduTokenSecret")
        mode = AtomicReference("normal")
        val base = server.url("/").toString().trimEnd('/')
        val host = server.url("/").host
        val options = BaiduDriverOptions(
            getAccessToken = { tokenRef.get() },
            onTokenExpired = { expired ->
                expiredTokens.add(expired)
                tokenRef.compareAndSet(expired, "")
            },
            httpClient = client,
            xpanBaseUrl = base,
            multimediaBaseUrl = base,
            allowCleartextTestHosts = true,
            allowedDlinkHostSuffixes = listOf(host)
        )
        driver = BaiduDriver(options)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/rest/2.0/xpan/file" -> {
                        listUrls.add(request.requestUrl.toString())
                        listUAs.add(request.getHeader("User-Agent"))
                        when (mode.get()) {
                            "401" -> MockResponse().setResponseCode(401)
                            "403" -> MockResponse().setResponseCode(403)
                            "ratelimit" -> jsonResponse("""{"errno":31034}""")
                            else -> jsonResponse(
                                """
                                {"errno":0,"list":[
                                  {"fs_id":111,"server_filename":"movie.mkv","path":"/movie.mkv","isdir":0,"size":4567,"server_mtime":1700000000},
                                  {"fs_id":222,"server_filename":"folder","path":"/folder","isdir":1,"size":0,"server_mtime":1700000001}
                                ]}
                                """.trimIndent()
                            )
                        }
                    }
                    "/rest/2.0/xpan/multimedia" -> {
                        mediaUrls.add(request.requestUrl.toString())
                        when (mode.get()) {
                            "expired" -> jsonResponse("""{"errno":9019}""")
                            "notfound" -> jsonResponse("""{"errno":-9}""")
                            "restricted" -> jsonResponse("""{"errno":9013}""")
                            "pageexpired" -> jsonResponse("""{"errno":112}""")
                            else -> jsonResponse(
                                """{"errno":0,"list":[{"fs_id":111,"dlink":"${server.url("/download/movie.mkv?x=1")}","size":4567}]}"""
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

    private fun fileEntry(id: String, name: String = "movie.mkv", isDir: Boolean = false) = DriveEntry(
        id = id,
        name = name,
        path = "/$name",
        isDir = isDir,
        panId = PanId.BAIDU,
        driverId = "baidu"
    )

    @Test
    fun checkAuthAndListDirUseAccessTokenAndXpanQuery() = runBlocking {
        assertTrue(driver.checkAuth().authenticated)
        val page = driver.listDir("/", null)
        assertEquals("baidu", page.driverId)
        assertEquals("/", page.path)
        assertEquals(2, page.entries.size)
        assertTrue(page.entries[0].isDir)
        // Folder entries expose the normalized path as id (Baidu dir API takes dir=/path).
        assertEquals("/folder", page.entries[0].id)
        assertEquals("folder", page.entries[0].name)
        // File entries keep fs_id for filemetas / download link resolution.
        assertEquals("111", page.entries[1].id)
        assertEquals(4567L, page.entries[1].sizeBytes)
        assertEquals(1700000000000L, page.entries[1].updatedAtEpochMs)
        assertEquals("全部文件", page.breadcrumbs.first().label)
        assertFalse(page.hasMore)

        val url = listUrls.first()
        assertTrue(url.contains("method=list"))
        assertTrue(url.contains("dir=%2F"))
        assertTrue(url.contains("order=name"))
        assertTrue(url.contains("start=0"))
        assertTrue(url.contains("limit=100"))
        assertTrue(url.contains("showempty=1"))
        assertTrue(url.contains("access_token=baiduTokenSecret"))
        assertEquals("pan.baidu.com", listUAs.first())

        val second = driver.listDir("/folder", "2")
        assertEquals(2, second.breadcrumbs.size)
        assertEquals("folder", second.breadcrumbs[1].label)
        assertEquals("/folder", second.breadcrumbs[1].path)
        val secondUrl = listUrls.last()
        assertTrue(secondUrl.contains("dir=%2Ffolder"))
        assertTrue(secondUrl.contains("start=100"))
    }

    @Test
    fun resolveDownloadCallsFilemetasAndAppendsAccessToken() = runBlocking {
        val result = driver.resolveDownload(fileEntry("111"))
        assertEquals("movie.mkv", result.fileName)
        assertEquals(4567L, result.sizeBytes)
        assertEquals(16, result.recommendedThreads)
        assertEquals("pan.baidu.com", result.headers["User-Agent"])
        assertTrue(result.url.startsWith(server.url("/download/movie.mkv").toString()))
        assertTrue(result.url.contains("x=1"))
        assertTrue(result.url.contains("access_token=baiduTokenSecret"))
        assertTrue(mediaUrls.first().contains("method=filemetas"))
        assertTrue(mediaUrls.first().contains("dlink=1"))
        assertTrue(mediaUrls.first().contains("fsids=%5B111%5D"))
        assertTrue(mediaUrls.first().contains("access_token=baiduTokenSecret"))
    }

    @Test
    fun rejectsFolderAndInvalidIdsAndMapsErrorsWithoutLeakingToken() = runBlocking {
        val folder = runCatching { driver.resolveDownload(fileEntry("222", "folder", isDir = true)) }.exceptionOrNull()
        assertTrue(folder is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folder as DriverError).code)

        val invalid = runCatching { driver.resolveDownload(fileEntry("not-a-number")) }.exceptionOrNull()
        assertTrue(invalid is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (invalid as DriverError).code)

        mode.set("ratelimit")
        val rateLimit = runCatching { driver.listDir("/", null) }.exceptionOrNull()
        assertTrue(rateLimit is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (rateLimit as DriverError).code)

        mode.set("restricted")
        val restricted = runCatching { driver.resolveDownload(fileEntry("111")) }.exceptionOrNull()
        assertTrue(restricted is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (restricted as DriverError).code)
        assertFalse(restricted.message.orEmpty().contains("baiduTokenSecret"))

        mode.set("pageexpired")
        val pageExpired = runCatching { driver.resolveDownload(fileEntry("111")) }.exceptionOrNull()
        assertTrue(pageExpired is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (pageExpired as DriverError).code)
        assertTrue((pageExpired as DriverError).retryable)

        mode.set("notfound")
        val notFound = runCatching { driver.resolveDownload(fileEntry("111")) }.exceptionOrNull()
        assertTrue(notFound is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (notFound as DriverError).code)
    }

    @Test
    fun expiredTokenInvalidatesAuthAndHttp401AlsoClearsToken() = runBlocking {
        mode.set("expired")
        val error = runCatching { driver.resolveDownload(fileEntry("111")) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (error as DriverError).code)
        assertEquals(listOf("baiduTokenSecret"), expiredTokens)
        assertEquals("", tokenRef.get())
        assertFalse(driver.checkAuth().authenticated)

        tokenRef.set("secondBaiduToken")
        mode.set("401")
        val listError = runCatching { driver.listDir("/", null) }.exceptionOrNull()
        assertTrue(listError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (listError as DriverError).code)
        assertEquals("", tokenRef.get())
        assertTrue(expiredTokens.contains("secondBaiduToken"))
    }

    @Test
    fun http403DoesNotInvalidateValidToken() = runBlocking {
        assertTrue(driver.checkAuth().authenticated)
        mode.set("403")
        val error = runCatching { driver.listDir("/", null) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (error as DriverError).code)
        assertFalse(error.message.orEmpty().contains("baiduTokenSecret"))
        assertEquals("baiduTokenSecret", tokenRef.get())
        assertTrue(expiredTokens.isEmpty())
        mode.set("normal")
        assertTrue(driver.checkAuth().authenticated)
    }

    @Test
    fun folderDownloadPlannerNavigatesNestedBaiduFoldersByPathNotFsId() = runBlocking {
        val requestedDirs = Collections.synchronizedList(mutableListOf<String?>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                if (path != "/rest/2.0/xpan/file") {
                    return MockResponse().setResponseCode(404)
                }
                val dir = request.requestUrl?.queryParameter("dir")
                requestedDirs.add(dir)
                val body = when (dir) {
                    "/" -> """
                        {"errno":0,"list":[
                          {"fs_id":111,"server_filename":"movie.mkv","path":"/movie.mkv","isdir":0,"size":4567,"server_mtime":1700000000},
                          {"fs_id":222,"server_filename":"folder","path":"/folder","isdir":1,"size":0,"server_mtime":1700000001}
                        ]}
                    """.trimIndent()
                    "/folder" -> """
                        {"errno":0,"list":[
                          {"fs_id":333,"server_filename":"sub","path":"/folder/sub","isdir":1,"size":0,"server_mtime":1700000002},
                          {"fs_id":444,"server_filename":"nested.txt","path":"/folder/nested.txt","isdir":0,"size":11,"server_mtime":1700000003}
                        ]}
                    """.trimIndent()
                    "/folder/sub" -> """
                        {"errno":0,"list":[
                          {"fs_id":555,"server_filename":"deep.bin","path":"/folder/sub/deep.bin","isdir":0,"size":22,"server_mtime":1700000004}
                        ]}
                    """.trimIndent()
                    else -> """{"errno":-9}"""
                }
                return jsonResponse(body)
            }
        }
        val root = DriveEntry(
            id = "/",
            name = "全部文件",
            path = "/",
            isDir = true,
            panId = PanId.BAIDU,
            driverId = "baidu"
        )
        val plan = FolderDownloadPlanner.plan(driver, root)

        // Must request dir=/folder and dir=/folder/sub, never dir=/222 or dir=/333.
        assertEquals(listOf("/", "/folder", "/folder/sub"), requestedDirs.toList())
        assertEquals(3, plan.items.size)
        assertEquals(4567L + 11L + 22L, plan.totalBytes)
        val relativeByName = plan.items.associate { it.entry.name to it.relativeSubdir }
        assertEquals("全部文件", relativeByName["movie.mkv"])
        assertEquals("全部文件/folder", relativeByName["nested.txt"])
        assertEquals("全部文件/folder/sub", relativeByName["deep.bin"])
        assertEquals("111", plan.items.first { it.entry.name == "movie.mkv" }.entry.id)
        assertTrue(plan.items.none { it.relativePath.contains("222") || it.relativePath.contains("333") })
        assertEquals(0, plan.skippedDirectories)
        assertFalse(plan.truncatedByLimit)
    }
}
