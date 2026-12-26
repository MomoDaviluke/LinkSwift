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
import java.time.Instant
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class AliyunDriverTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var driver: AliyunDriver
    private lateinit var credsRef: AtomicReference<AliyunCredentials?>
    private lateinit var mode: AtomicReference<String>
    private lateinit var tokenMode: AtomicReference<String>
    private lateinit var userMode: AtomicReference<String>
    private val savedCreds = Collections.synchronizedList(mutableListOf<AliyunCredentials>())
    private var clearCalls = 0
    private val refreshListAttempts = AtomicInteger(0)
    private val listAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val listBodies = Collections.synchronizedList(mutableListOf<String>())
    private val listCanaries = Collections.synchronizedList(mutableListOf<String?>())
    private val listReferers = Collections.synchronizedList(mutableListOf<String?>())
    private val tokenBodies = Collections.synchronizedList(mutableListOf<String>())
    private val tokenCanaries = Collections.synchronizedList(mutableListOf<String?>())
    private val tokenReferers = Collections.synchronizedList(mutableListOf<String?>())
    private val tokenAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val userGetBodies = Collections.synchronizedList(mutableListOf<String>())
    private val userGetAuths = Collections.synchronizedList(mutableListOf<String?>())
    private val downloadBodies = Collections.synchronizedList(mutableListOf<String>())
    private val downloadAuths = Collections.synchronizedList(mutableListOf<String?>())

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()
        credsRef = AtomicReference(
            AliyunCredentials(
                accessToken = "aliyunTokenSecret",
                tokenType = "Bearer",
                defaultDriveId = "drive001"
            )
        )
        mode = AtomicReference("normal")
        tokenMode = AtomicReference("ok")
        userMode = AtomicReference("ok")
        val base = server.url("/").toString().trimEnd('/')
        val host = server.url("/").host
        driver = AliyunDriver(
            AliyunDriverOptions(
                getCredentials = { credsRef.get() },
                saveCredentials = { next ->
                    savedCreds.add(next)
                    credsRef.set(next)
                },
                clearCredentials = {
                    clearCalls++
                    credsRef.set(null)
                },
                httpClient = client,
                authBaseUrl = base,
                userBaseUrl = base,
                apiBaseUrl = base,
                allowCleartextTestHosts = true,
                allowedDownloadHostSuffixes = listOf(host)
            )
        )
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/adrive/v3/file/list" -> {
                        listAuths.add(request.getHeader("Authorization"))
                        listCanaries.add(request.getHeader("X-Canary"))
                        listReferers.add(request.getHeader("Referer"))
                        listBodies.add(request.body.readUtf8())
                        when (mode.get()) {
                            "refreshOnce" -> {
                                if (refreshListAttempts.incrementAndGet() == 1) {
                                    MockResponse().setResponseCode(401)
                                } else {
                                    normalList()
                                }
                            }
                            "401" -> MockResponse().setResponseCode(401)
                            "403" -> MockResponse().setResponseCode(403)
                            "429" -> MockResponse().setResponseCode(429)
                            "404" -> MockResponse().setResponseCode(404)
                            "500" -> MockResponse().setResponseCode(500)
                            "forbiddenCode" -> jsonResponse("""{"code":"Forbidden.File"}""")
                            "accessDeniedCode" -> jsonResponse("""{"code":"AccessDenied"}""")
                            "notFoundCode" -> jsonResponse("""{"code":"NotFound.File"}""")
                            "expiredCode" -> jsonResponse("""{"code":"AccessTokenExpired"}""")
                            "badCode" -> jsonResponse("""{"code":"InternalError"}""")
                            "invalidJson" -> MockResponse().setResponseCode(200).setBody("oops")
                            else -> normalList()
                        }
                    }
                    "/v2/account/token" -> {
                        tokenBodies.add(request.body.readUtf8())
                        tokenCanaries.add(request.getHeader("X-Canary"))
                        tokenReferers.add(request.getHeader("Referer"))
                        tokenAuths.add(request.getHeader("Authorization"))
                        if (tokenMode.get() == "fail") {
                            MockResponse().setResponseCode(400).setHeader("Content-Type", "application/json")
                                .setBody("""{"code":"InvalidParameter"}""")
                        } else {
                            jsonResponse(
                                """{"access_token":"freshAliyunToken","token_type":"Bearer","refresh_token":"freshAliyunRefresh","expire_time":"2025-06-01T00:00:00Z"}"""
                            )
                        }
                    }
                    "/v2/user/get" -> {
                        userGetBodies.add(request.body.readUtf8())
                        userGetAuths.add(request.getHeader("Authorization"))
                        if (userMode.get() == "invalid") {
                            jsonResponse("""{"code":"OK"}""")
                        } else {
                            jsonResponse("""{"default_drive_id":"drive123","resource_drive_id":"res456"}""")
                        }
                    }
                    "/v2/file/get_download_url" -> {
                        downloadBodies.add(request.body.readUtf8())
                        downloadAuths.add(request.getHeader("Authorization"))
                        when (mode.get()) {
                            "download401" -> MockResponse().setResponseCode(401)
                            "download403" -> MockResponse().setResponseCode(403)
                            "download429" -> MockResponse().setResponseCode(429)
                            "download404" -> MockResponse().setResponseCode(404)
                            "downloadNoUrl" -> jsonResponse("""{"size":88}""")
                            else -> jsonResponse(
                                """{"url":"${server.url("/cdn/ali.mkv")}","size":8888}"""
                            )
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
    }

    private fun normalList(): MockResponse = jsonResponse(
        """
        {"items":[
          {"file_id":"file1","name":"movie.mkv","type":"file","size":12345,"updated_at":"2024-01-02T03:04:05.000Z","parent_file_id":"root"},
          {"file_id":"dir1","name":"docs","type":"folder","size":0,"updated_at":"2024-01-02T03:04:06.000Z","parent_file_id":"root"}
        ],"next_marker":"marker-2"}
        """.trimIndent()
    )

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
        panId = PanId.ALIYUN,
        driverId = "aliyun"
    )

    @Test
    fun checkAuthAndLogoutUseInjectedCredentialCallbacks() = runBlocking {
        assertEquals("aliyun", driver.id)
        assertEquals(PanId.ALIYUN, driver.panId)
        assertEquals("阿里云盘", driver.displayName)
        assertTrue(driver.capabilities.browse)
        assertTrue(driver.capabilities.directDownload)
        assertFalse(driver.capabilities.search)
        assertFalse(driver.capabilities.shareResolve)
        assertEquals(AuthKind.OAUTH, driver.capabilities.authKind)

        assertTrue(driver.checkAuth().authenticated)
        credsRef.set(AliyunCredentials(accessToken = "   "))
        assertFalse(driver.checkAuth().authenticated)
        credsRef.set(null)
        assertFalse(driver.checkAuth().authenticated)
        credsRef.set(AliyunCredentials(accessToken = "aliyunTokenSecret"))
        assertTrue(driver.logout())
        assertEquals(1, clearCalls)
        assertNull(credsRef.get())
        assertFalse(driver.checkAuth().authenticated)
    }

    @Test
    fun listDirUsesBearerCanaryAndNextMarkerPagination() = runBlocking {
        val page = driver.listDir(null, null)
        assertEquals("aliyun", page.driverId)
        assertEquals("root", page.dirId)
        assertEquals("/", page.path)
        assertEquals(2, page.entries.size)
        assertTrue(page.entries[0].isDir)
        assertEquals("dir1", page.entries[0].id)
        assertEquals("docs", page.entries[0].name)
        assertEquals("file1", page.entries[1].id)
        assertEquals("movie.mkv", page.entries[1].name)
        assertEquals(12345L, page.entries[1].sizeBytes)
        assertEquals(Instant.parse("2024-01-02T03:04:05.000Z").toEpochMilli(), page.entries[1].updatedAtEpochMs)
        assertEquals("全部文件", page.breadcrumbs.first().label)
        assertTrue(page.hasMore)
        assertEquals("marker-2", page.nextCursor)

        assertEquals("Bearer aliyunTokenSecret", listAuths.first())
        assertEquals("client=windows,app=adrive,version=v6.0.0", listCanaries.first())
        assertEquals("https://www.alipan.com/", listReferers.first())
        val firstBody = listBodies.first()
        assertTrue(firstBody.contains("\"drive_id\":\"drive001\""))
        assertTrue(firstBody.contains("\"parent_file_id\":\"root\""))
        assertTrue(firstBody.contains("\"limit\":100"))
        assertTrue(firstBody.contains("\"marker\":\"\""))
        assertTrue(firstBody.contains("\"order_by\":\"name\""))
        assertTrue(firstBody.contains("\"order_direction\":\"ASC\""))

        val nested = driver.listDir("dir1", "marker-2")
        assertEquals("dir1", nested.dirId)
        assertEquals("/dir1", nested.path)
        assertEquals(2, nested.breadcrumbs.size)
        assertEquals("当前目录", nested.breadcrumbs[1].label)
        val secondBody = listBodies.last()
        assertTrue(secondBody.contains("\"parent_file_id\":\"dir1\""))
        assertTrue(secondBody.contains("\"marker\":\"marker-2\""))

        val invalid = runCatching { driver.listDir("../bad", null) }.exceptionOrNull()
        assertTrue(invalid is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (invalid as DriverError).code)
    }

    @Test
    fun resolvesDriveIdFromUserGetAndPersistsIt() = runBlocking {
        credsRef.set(AliyunCredentials(accessToken = "aliyunTokenSecret", tokenType = "Bearer"))
        val page = driver.listDir(null, null)
        assertEquals(2, page.entries.size)
        assertEquals(1, userGetBodies.size)
        assertEquals("Bearer aliyunTokenSecret", userGetAuths.first())
        assertTrue(listBodies.first().contains("\"drive_id\":\"drive123\""))
        val saved = savedCreds.last()
        assertEquals("drive123", saved.defaultDriveId)
        assertEquals("res456", saved.resourceDriveId)
        assertEquals("aliyunTokenSecret", saved.accessToken)

        // Cached drive id avoids another /v2/user/get call.
        driver.listDir(null, null)
        assertEquals(1, userGetBodies.size)

        userMode.set("invalid")
        credsRef.set(AliyunCredentials(accessToken = "aliyunTokenSecret", tokenType = "Bearer"))
        val error = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (error as DriverError).code)
        assertFalse((error as DriverError).retryable)
        assertTrue(error.message.orEmpty().contains("空间标识"))
    }

    @Test
    fun resolveDownloadUsesDriveIdAndReturnsRefererOnlyHeaders() = runBlocking {
        val result = driver.resolveDownload(fileEntry("file1"))
        assertEquals(server.url("/cdn/ali.mkv").toString(), result.url)
        assertEquals("movie.mkv", result.fileName)
        assertEquals(8888L, result.sizeBytes)
        assertEquals(16, result.recommendedThreads)
        assertEquals(mapOf("Referer" to "https://www.alipan.com/"), result.headers)
        assertTrue(downloadBodies.first().contains("\"drive_id\":\"drive001\""))
        assertTrue(downloadBodies.first().contains("\"file_id\":\"file1\""))
        assertEquals("Bearer aliyunTokenSecret", downloadAuths.first())

        val folder = runCatching { driver.resolveDownload(fileEntry("dir1", "docs", isDir = true)) }.exceptionOrNull()
        assertTrue(folder is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (folder as DriverError).code)

        val invalidId = runCatching { driver.resolveDownload(fileEntry("../bad")) }.exceptionOrNull()
        assertTrue(invalidId is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (invalidId as DriverError).code)

        mode.set("downloadNoUrl")
        val noUrl = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(noUrl is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (noUrl as DriverError).code)
    }

    @Test
    fun refreshesAccessTokenOn401AndPersistsRotatedCredentials() = runBlocking {
        credsRef.set(
            AliyunCredentials(
                accessToken = "aliyunTokenSecret",
                tokenType = "Bearer",
                refreshToken = "aliyunRefreshSecret",
                defaultDriveId = "drive001"
            )
        )
        mode.set("refreshOnce")
        val page = driver.listDir(null, null)
        assertEquals(2, page.entries.size)
        assertEquals(2, listAuths.size)
        assertEquals("Bearer aliyunTokenSecret", listAuths[0])
        assertEquals("Bearer freshAliyunToken", listAuths[1])
        assertEquals(1, tokenBodies.size)
        assertTrue(tokenBodies.first().contains("\"grant_type\":\"refresh_token\""))
        assertTrue(tokenBodies.first().contains("\"refresh_token\":\"aliyunRefreshSecret\""))
        assertEquals("client=windows,app=adrive,version=v6.0.0", tokenCanaries.first())
        assertEquals("https://www.alipan.com/", tokenReferers.first())
        assertNull(tokenAuths.first())
        val updated = credsRef.get()!!
        assertEquals("freshAliyunToken", updated.accessToken)
        assertEquals("freshAliyunRefresh", updated.refreshToken)
        assertEquals("Bearer", updated.tokenType)
        assertEquals("2025-06-01T00:00:00Z", updated.expireTime)
        assertEquals("drive001", updated.defaultDriveId)
        assertEquals("freshAliyunToken", savedCreds.last().accessToken)
    }

    @Test
    fun withoutRefreshTokenOrFailedRefreshMapsToAuthExpired() = runBlocking {
        mode.set("401")
        val error = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (error as DriverError).code)
        assertFalse((error as DriverError).retryable)
        assertFalse(error.message.orEmpty().contains("aliyunTokenSecret"))
        assertTrue(tokenBodies.isEmpty())

        credsRef.set(
            AliyunCredentials(
                accessToken = "aliyunTokenSecret",
                refreshToken = "aliyunRefreshSecret",
                defaultDriveId = "drive001"
            )
        )
        tokenMode.set("fail")
        val refreshError = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(refreshError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (refreshError as DriverError).code)
        assertEquals(1, tokenBodies.size)
        assertEquals("aliyunTokenSecret", credsRef.get()?.accessToken)
    }

    @Test
    fun maps403429404UpstreamCodesAndInvalidResponses() = runBlocking {
        mode.set("403")
        val forbidden = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(forbidden is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (forbidden as DriverError).code)
        assertFalse((forbidden as DriverError).retryable)
        assertTrue(forbidden.message.orEmpty().contains("无权限"))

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

        mode.set("forbiddenCode")
        val forbiddenCode = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(forbiddenCode is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (forbiddenCode as DriverError).code)
        assertFalse((forbiddenCode as DriverError).retryable)

        mode.set("accessDeniedCode")
        val accessDenied = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(accessDenied is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (accessDenied as DriverError).code)
        assertFalse((accessDenied as DriverError).retryable)

        mode.set("notFoundCode")
        val notFoundCode = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(notFoundCode is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (notFoundCode as DriverError).code)

        mode.set("expiredCode")
        val expired = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(expired is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (expired as DriverError).code)

        mode.set("badCode")
        val badCode = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(badCode is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (badCode as DriverError).code)
        assertTrue((badCode as DriverError).retryable)

        mode.set("invalidJson")
        val invalidJson = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(invalidJson is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (invalidJson as DriverError).code)
        assertTrue((invalidJson as DriverError).retryable)

        mode.set("download403")
        val downloadForbidden = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(downloadForbidden is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (downloadForbidden as DriverError).code)
        assertFalse((downloadForbidden as DriverError).retryable)

        mode.set("download429")
        val downloadRate = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(downloadRate is DriverError)
        assertEquals(DriverErrorCode.RATE_LIMITED, (downloadRate as DriverError).code)

        mode.set("download404")
        val downloadNotFound = runCatching { driver.resolveDownload(fileEntry("file1")) }.exceptionOrNull()
        assertTrue(downloadNotFound is DriverError)
        assertEquals(DriverErrorCode.NOT_FOUND, (downloadNotFound as DriverError).code)
    }
}
