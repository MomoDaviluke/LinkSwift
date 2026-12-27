package com.linkswift.core.driver

import com.linkswift.core.auth.SecretCipher
import com.linkswift.core.auth.SecretCodec
import com.linkswift.core.auth.WebDavMountInput
import com.linkswift.core.auth.WebDavMountStore
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64
import java.util.Collections
import java.util.concurrent.TimeUnit

class WebDavDriverTest {
    @Test
    fun absoluteDefaultPortMatchesMount() {
        val xml = """<d:multistatus xmlns:d="DAV:"><d:response>
            <d:href>https://dav.example.com:443/dav/document.txt</d:href>
            <d:propstat><d:prop><d:displayname>document.txt</d:displayname></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"""
        val entries = WebDavXml.parseWebDavPropfindXml(xml,
            ParseWebDavPropfindOptions("webdav:x", "https://dav.example.com/dav", "/", "/"))
        assertEquals("document.txt", entries.single().name)
    }

    @get:Rule
    val temp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var store: WebDavMountStore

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

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()
        store = WebDavMountStore(
            File(temp.root, "webdav.json"),
            SecretCodec(FakeCipher(), "webdav")
        )
    }

    @After
    fun tearDown() {
        runCatching { server.shutdown() }
        runCatching { client.dispatcher.executorService.shutdown() }
        runCatching { client.connectionPool.evictAll() }
    }

    private fun multistatusXml(basePath: String): String = """
        <?xml version="1.0" encoding="utf-8"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>$basePath/</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:displayname>root</d:displayname>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>$basePath/sub%20dir/</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:displayname>子目录</d:displayname>
                <d:getlastmodified>Mon, 01 Jan 2024 12:00:00 GMT</d:getlastmodified>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>$basePath/report%20100%25.pdf</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <d:displayname>report &amp; 100%.pdf</d:displayname>
                <d:getcontentlength>1234</d:getcontentlength>
                <d:getcontenttype>application/pdf</d:getcontenttype>
                <d:getlastmodified>Tue, 02 Jan 2024 08:30:00 GMT</d:getlastmodified>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>$basePath/../etc/passwd</d:href>
            <d:propstat><d:prop><d:resourcetype/><d:displayname>bad</d:displayname></d:prop></d:propstat>
          </d:response>
          <d:response>
            <d:href>https://evil.example/secret</d:href>
            <d:propstat><d:prop><d:resourcetype/><d:displayname>external</d:displayname></d:prop></d:propstat>
          </d:response>
        </d:multistatus>
    """.trimIndent()

    @Test
    fun propfindListsDirectoryWithEncodingSafetyAndBasicAuth() = runBlocking {
        val mount = store.upsert(
            WebDavMountInput(
                name = "家庭 NAS",
                baseUrl = server.url("/dav").toString().trimEnd('/'),
                username = "alice",
                password = "webdavTestSecret",
                rootPath = "/root 目录"
            )
        )
        val expectedBase = "/dav/root%20%E7%9B%AE%E5%BD%95"
        val requests = Collections.synchronizedList(mutableListOf<RecordedRequest>())
        val expectedAuth = "Basic " + Base64.getEncoder().encodeToString("alice:webdavTestSecret".toByteArray())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests.add(request)
                assertEquals("PROPFIND", request.method)
                assertEquals("alice", request.getHeader("Authorization")?.let { auth ->
                    String(Base64.getDecoder().decode(auth.removePrefix("Basic ")), Charsets.UTF_8)
                }?.substringBefore(':'))
                assertEquals(expectedAuth, request.getHeader("Authorization"))
                assertTrue(request.getHeader("Content-Type")?.startsWith("application/xml") == true)
                val depth = request.getHeader("Depth")
                return if (depth == "0") {
                    MockResponse().setResponseCode(207)
                        .setHeader("Content-Type", "application/xml; charset=utf-8")
                        .setBody("<d:multistatus xmlns:d=\"DAV:\"></d:multistatus>")
                } else {
                    MockResponse().setResponseCode(207)
                        .setHeader("Content-Type", "application/xml; charset=utf-8")
                        .setBody(multistatusXml(expectedBase))
                }
            }
        }
        val driver = WebDavDriver(mount.id, store, client)
        val page = driver.listDir("/", null)
        assertEquals("webdav:${mount.id}", page.driverId)
        assertEquals("/", page.path)
        assertEquals(2, page.entries.size)
        assertTrue(page.entries[0].isDir)
        assertEquals("子目录", page.entries[0].name)
        assertEquals("/sub dir", page.entries[0].path)
        assertFalse(page.entries[1].isDir)
        assertEquals("report & 100%.pdf", page.entries[1].name)
        assertEquals("/report 100%.pdf", page.entries[1].path)
        assertEquals(1234L, page.entries[1].sizeBytes)
        assertEquals("application/pdf", page.entries[1].mimeType)
        assertTrue(page.entries[1].updatedAtEpochMs > 0L)
        assertEquals("家庭 NAS", page.breadcrumbs.first().label)
        assertFalse(page.hasMore)
        assertEquals("$expectedBase/", requests.first().requestUrl?.encodedPath)
        assertEquals("1", requests.first().getHeader("Depth"))

        val file = page.entries[1]
        val resolved = driver.resolveDownload(file)
        assertEquals("$expectedBase/report%20100%25.pdf", resolved.url.removePrefix(server.url("/").toString().trimEnd('/')))
        assertEquals("report & 100%.pdf", resolved.fileName)
        assertEquals(1234L, resolved.sizeBytes)
        assertEquals(expectedAuth, resolved.headers["Authorization"])

        val dirResult = runCatching { driver.resolveDownload(page.entries[0]) }.exceptionOrNull()
        assertTrue(dirResult is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (dirResult as DriverError).code)

        val testResult = driver.testConnection()
        assertTrue(testResult.ok)
        assertEquals("WebDAV 连接成功", testResult.message)
    }

    @Test
    fun mapsAuthFailureAndBlocksCrossOriginRedirect() = runBlocking {
        val mount = store.upsert(
            WebDavMountInput(
                name = "NAS",
                baseUrl = server.url("/dav").toString().trimEnd('/'),
                username = "alice",
                password = "webdavTestSecret"
            )
        )
        var mode = "401"
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (mode) {
                "401" -> MockResponse().setResponseCode(401)
                else -> MockResponse().setResponseCode(302).setHeader("Location", "https://evil.example/steal")
            }
        }
        val driver = WebDavDriver(mount.id, store, client)
        val authError = runCatching { driver.listDir("/", null) }.exceptionOrNull()
        assertTrue(authError is DriverError)
        assertEquals(DriverErrorCode.AUTH_EXPIRED, (authError as DriverError).code)

        mode = "redirect"
        val redirectError = runCatching { driver.listDir("/", null) }.exceptionOrNull()
        assertTrue(redirectError is DriverError)
        assertEquals(DriverErrorCode.UNKNOWN, (redirectError as DriverError).code)
        assertTrue(redirectError.message.orEmpty().contains("非同源"))
        assertFalse((redirectError as DriverError).retryable)
        val redirectTest = driver.testConnection()
        assertFalse(redirectTest.ok)
        assertTrue(redirectTest.message.contains("重定向"))
    }

    @Test
    fun propfindXmlRejectsDoctypeAndTraversalEntries() {
        val xml = """
            <!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
            <d:multistatus xmlns:d="DAV:"></d:multistatus>
        """.trimIndent()
        val error = assertThrows(DriverError::class.java) {
            WebDavXml.parseWebDavPropfindXml(
                xml,
                ParseWebDavPropfindOptions("webdav:x", "https://dav.example.com/dav", "/", "/")
            )
        }
        assertEquals(DriverErrorCode.UNKNOWN, error.code)
        assertTrue(error.message.orEmpty().contains("不安全"))
    }
}
