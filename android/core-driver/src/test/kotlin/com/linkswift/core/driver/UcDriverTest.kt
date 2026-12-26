package com.linkswift.core.driver

import com.linkswift.core.auth.IsolatedCookieStore
import com.linkswift.core.auth.SecretCipher
import com.linkswift.core.auth.SecretCodec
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
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class UcDriverTest {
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

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var driver: UcDriver
    private lateinit var mode: AtomicReference<String>
    private val sortUrls = Collections.synchronizedList(mutableListOf<String>())
    private val sortCookies = Collections.synchronizedList(mutableListOf<String?>())
    private val sortUAs = Collections.synchronizedList(mutableListOf<String?>())
    private val sortReferers = Collections.synchronizedList(mutableListOf<String?>())
    private val sortSecChUas = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadUrls = Collections.synchronizedList(mutableListOf<String>())
    private val downloadBodies = Collections.synchronizedList(mutableListOf<String>())
    private val downloadCookies = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadUAs = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadReferers = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadSecChUas = Collections.synchronizedList(mutableListOf<String?>())
    private var cookieHeader = "__puus=ucCookieSecret; __pus=ucPusValue"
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
        driver = UcDriver(
            UcDriverOptions(
                getCookieHeader = { cookieHeader },
                hasAuthCookies = { hasAuth },
                clearAuthCookies = {
                    clearCalls++
                    hasAuth = false
                },
                httpClient = client,
                apiBaseUrl = base,
                allowCleartextTestHosts = true,
                allowedDownloadHostSuffixes = listOf(host),
                credentialHostSuffixes = listOf(host)
            )
        )
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/1/clouddrive/file/sort" -> {
                        sortUrls.add(request.requestUrl.toString())
                        sortCookies.add(request.getHeader("Cookie"))
                        sortUAs.add(request.getHeader("User-Agent"))
                        sortReferers.add(request.getHeader("Referer"))
                        sortSecChUas.add(request.getHeader("Sec-Ch-Ua"))
                        when (mode.get()) {
                            "401" -> MockResponse().setResponseCode(401)
                            "403" -> MockResponse().setResponseCode(403)
                            "429" -> MockResponse().setResponseCode(429)
                            "500" -> MockResponse().setResponseCode(500)
                            "status403" -> jsonResponse("""{"status":403,"code":0}""")
                            "status429" -> jsonResponse("""{"status":429,"code":0}""")
                            "code23018" -> jsonResponse("""{"status":200,"code":23018}""")
                            "badjson" -> MockResponse().setResponseCode(200).setBody("not-json")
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
                    "/1/clouddrive/file/download" -> {
                        downloadUrls.add(request.requestUrl.toString())
                        downloadBodies.add(request.body.readUtf8())
                        downloadCookies.add(request.getHeader("Cookie"))
                        downloadUAs.add(request.getHeader("User-Agent"))
                        downloadReferers.add(request.getHeader("Referer"))
                        downloadSecChUas.add(request.getHeader("Sec-Ch-Ua"))
                        when (mode.get()) {
                            "download401" -> MockResponse().setResponseCode(401)
                            "download403" -> MockResponse().setResponseCode(403)
                            "download429" -> MockResponse().setResponseCode(429)
                            "empty" -> jsonResponse("""{"status":200,"code":0,"data":[]}""")
                            "mismatch" -> jsonResponse(
                                """{"status":200,"code":0,"data":[{"fid":"other","file_name":"x.pdf","size":1,"download_url":"${server.url("/cdn/x.pdf")}"}]}"""
                            )
                            "nodata" -> jsonResponse(
                                """{"status":200,"code":0,"data":[{"fid":"file1","file_name":"a.pdf","size":123}]}"""
                            )
                            else -> {
                                val bodyText = downloadBodies.last()
                                val isFile2 = bodyText.contains("file2")
                                val fid = if (isFile2) "file2" else "file1"
                                val downloadUrl = if (isFile2) {
                                    server.url("/cdn/b.bin?sp=2048").toString()
                                } else {
                                    server.url("/cdn/a.pdf?sp=2048").toString()
                                }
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
        panId = PanId.UC,
        driverId = "uc"
    )

    @Test
    fun checkAuthRequiresAuthFlagAndPuusCookieAndLogoutClears() = runBlocking {
        assertEquals("uc", driver.id)
        assertEquals(PanId.UC, driver.panId)
        assertEquals("UC 网盘", driver.displayName)
        assertTrue(driver.capabilities.browse)
        assertTrue(driver.capabilities.directDownload)
        assertFalse(driver.capabilities.search)
        assertFalse(driver.capabilities.shareResolve)
        assertEquals(AuthKind.COOKIE, driver.capabilities.authKind)

        val status = driver.checkAuth()
        assertTrue(status.authenticated)
        assertTrue(status.detail.contains("已登录"))

        cookieHeader = "__pus=onlyPus"
        assertFalse(driver.checkAuth().authenticated)

        cookieHeader = "__puus=ucCookieSecret"
        hasAuth = false
        assertFalse(driver.checkAuth().authenticated)

        hasAuth = true
        assertTrue(driver.logout())
        assertEquals(1, clearCalls)
        assertFalse(driver.checkAuth().authenticated)
    }

    @Test
    fun cookieStoreModeUsesIsolatedUcPartitionForAuth() = runBlocking {
        val store = IsolatedCookieStore(
            File(temp.root, "cookies.json"),
            SecretCodec(FakeCipher(), "cookies")
        )
        store.importRawCookieHeader(PanId.UC, ".uc.cn", "__puus=storeSecret; __pus=storePus")
        val storeDriver = UcDriver(
            UcDriverOptions(
                cookieStore = store,
                httpClient = client
            )
        )
        val status = storeDriver.checkAuth()
        assertTrue(status.authenticated)
        assertEquals("已登录UC 网盘", status.detail)

        store.clearPan(PanId.UC)
        assertFalse(storeDriver.checkAuth().authenticated)
    }

    @Test
    fun listDirUsesDesktopEndpointHeadersPagingAndSortsDirsFirst() = runBlocking {
        val page = driver.listDir(null, null)
        assertEquals("uc", page.driverId)
        assertEquals("0", page.dirId)
        assertEquals("/", page.path)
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
        assertTrue(sortUrl.contains("pr=UCBrowser"))
        assertTrue(sortUrl.contains("fr=pc"))
        assertTrue(sortUrl.contains("pdir_fid=0"))
        assertTrue(sortUrl.contains("_page=1"))
        assertTrue(sortUrl.contains("_size=100"))
        assertTrue(sortUrl.contains("_fetch_total=1"))
        assertTrue(sortUrl.contains("_fetch_sub_dirs=0"))
        assertTrue(sortUrl.contains("_sort=file_type%3Aasc%2Cfile_name%3Aasc"))
        assertTrue(sortCookies.first().orEmpty().contains("__puus=ucCookieSecret"))
        assertTrue(sortUAs.first().orEmpty().contains("uc-cloud-drive/1.8.8"))
        assertTrue(sortUAs.first().orEmpty().contains("Channel/ucpan_other_ch"))
        assertEquals("https://drive.uc.cn/", sortReferers.first())
        assertEquals(
            "\"Not=A?Brand\";v=\"99\", \"Chromium\";v=\"100\", \"Google Chrome\";v=\"100\"",
            sortSecChUas.first()
        )

        val nested = driver.listDir("dir1", "2")
        assertEquals("dir1", nested.dirId)
        assertEquals("/dir1", nested.path)
        assertEquals(2, nested.breadcrumbs.size)
        assertEquals("当前目录", nested.breadcrumbs[1].label)
        assertTrue(sortUrls.last().contains("pdir_fid=dir1"))
        assertTrue(sortUrls.last().contains("_page=2"))

        val invalid = runCatching { driver.listDir("../bad", null) }.exceptionOrNull()
        assertTrue(invalid is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (invalid as DriverError).code)
        assertFalse(invalid.retryable)
    }

    @Test
    fun resolveDownloadPostsOnlyFidsAndDoesNotGuessSpOrAcquireToken() = runBlocking {
        val result = driver.resolveDownload(fileEntry("file1", "a.pdf"))
        assertEquals(server.url("/cdn/a.pdf?sp=2048").toString(), result.url)
        assertEquals("a.pdf", result.fileName)
        assertEquals(123L, result.sizeBytes)
        assertEquals(48, result.recommendedThreads)
        assertTrue(result.headers["User-Agent"].orEmpty().contains("uc-cloud-drive/1.8.8"))
        assertEquals("https://drive.uc.cn/", result.headers["Referer"])
        assertEquals(
            "\"Not=A?Brand\";v=\"99\", \"Chromium\";v=\"100\", \"Google Chrome\";v=\"100\"",
            result.headers["Sec-Ch-Ua"]
        )
        assertEquals("__puus=ucCookieSecret; __pus=ucPusValue", result.headers["Cookie"])
        // UC driver must not guess sp= server-side speed caps.
        assertNull(result.serverSpeedCapHint)

        assertEquals("""{"fids":["file1"]}""", downloadBodies.first())
        assertFalse(downloadBodies.first().contains("token"))
        assertFalse(downloadBodies.first().contains("speedup_session"))
        val downloadUrl = downloadUrls.first()
        assertTrue(downloadUrl.contains("pr=UCBrowser"))
        assertTrue(downloadUrl.contains("fr=pc"))
        assertTrue(downloadUrl.contains("sys=win32"))
        assertTrue(downloadUrl.contains("ve=1.8.8"))
        assertTrue(downloadUAs.first().orEmpty().contains("uc-cloud-drive/1.8.8"))
        assertEquals("https://drive.uc.cn/", downloadReferers.first())
        assertTrue(downloadCookies.first().orEmpty().contains("__puus=ucCookieSecret"))
        assertEquals(
            "\"Not=A?Brand\";v=\"99\", \"Chromium\";v=\"100\", \"Google Chrome\";v=\"100\"",
            downloadSecChUas.first()
        )

        val second = driver.resolveDownload(fileEntry("file2", "b.bin"))
        assertEquals(server.url("/cdn/b.bin?sp=2048").toString(), second.url)
        assertEquals("""{"fids":["file2"]}""", downloadBodies.last())
        assertNull(second.serverSpeedCapHint)
        // Unknown endpoints (e.g. acquire_dl_token) would return 404 and fail the call above.
        assertEquals(2, downloadUrls.size)
    }

    @Test
    fun rejectsFolderInvalidIdsAndMapsAuthAndRateLimitWithoutLeakingCookie() = runBlocking {
        val folderError = runCatching { driver.resolveDownload(fileEntry("dir1", "docs", isDir = true)) }.exceptionOrNull()
        assertTrue(folderError is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folderError as DriverError).code)
        assertFalse(folderError.retryable)

        val invalidId = runCatching { driver.resolveDownload(fileEntry("../bad")) }.exceptionOrNull()
        assertTrue(invalidId is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (invalidId as DriverError).code)

        mode.set("401")
        val authError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(authError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (authError as DriverError).code)
        assertFalse(authError.message.orEmpty().contains("ucCookieSecret"))

        mode.set("403")
        val forbiddenHttp = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(forbiddenHttp is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (forbiddenHttp as DriverError).code)

        mode.set("429")
        val rateLimited = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(rateLimited is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (rateLimited as DriverError).code)
        assertTrue((rateLimited as DriverError).retryable)

        mode.set("download401")
        val downloadAuth = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(downloadAuth is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (downloadAuth as DriverError).code)

        mode.set("download429")
        val downloadRate = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(downloadRate is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (downloadRate as DriverError).code)

        hasAuth = false
        val noAuth = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(noAuth is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (noAuth as DriverError).code)
        hasAuth = true
        cookieHeader = "__pus=noPuus"
        val noPuus = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(noPuus is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (noPuus as DriverError).code)
    }

    @Test
    fun mapsUpstreamCodesAndMismatchResponses() = runBlocking {
        mode.set("status403")
        val forbidden = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(forbidden is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (forbidden as DriverError).code)
        assertFalse((forbidden as DriverError).retryable)
        assertTrue(forbidden.message.orEmpty().contains("无权限"))

        mode.set("status429")
        val statusRate = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(statusRate is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (statusRate as DriverError).code)

        mode.set("code23018")
        val restricted = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(restricted is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (restricted as DriverError).code)
        assertFalse((restricted as DriverError).retryable)
        assertTrue(restricted.message.orEmpty().contains("暂不允许下载该文件"))

        mode.set("500")
        val upstream = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(upstream is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (upstream as DriverError).code)
        assertTrue((upstream as DriverError).retryable)

        mode.set("badjson")
        val badJson = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(badJson is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (badJson as DriverError).code)
        assertTrue((badJson as DriverError).retryable)

        mode.set("empty")
        val empty = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(empty is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (empty as DriverError).code)

        mode.set("nodata")
        val noUrl = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(noUrl is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (noUrl as DriverError).code)

        mode.set("mismatch")
        val mismatch = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(mismatch is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (mismatch as DriverError).code)
        assertFalse((mismatch as DriverError).retryable)
        assertTrue(mismatch.message.orEmpty().contains("标识不匹配"))
    }
}
