package com.linkswift.core.download

import com.linkswift.core.model.DownloadSourceRef
import com.linkswift.core.model.PanId
import com.linkswift.core.model.SourceScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.security.MessageDigest
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class ChunkedDownloadEngineTest {
    @get:Rule
    val temp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .build()
    }

    @After
    fun tearDown() {
        runCatching { server.shutdown() }
        runCatching { client.dispatcher.executorService.shutdown() }
        runCatching { client.connectionPool.evictAll() }
    }

    private val sampleData: ByteArray =
        ByteArray(512 * 1024) { index -> ((index * 31 + 7) and 0xff).toByte() }

    private fun sha256(data: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(data)
        return digest.joinToString("") { "%02x".format(it) }
    }

    private fun parseRange(header: String?): Pair<Long, Long>? {
        if (header == null) return null
        val match = Regex("bytes=(\\d+)-(\\d+)").find(header) ?: return null
        return match.groupValues[1].toLong() to match.groupValues[2].toLong()
    }

    private fun headResponse(data: ByteArray, rangeSupported: Boolean = true): MockResponse {
        val response = MockResponse()
            .setResponseCode(200)
            .setHeader("Content-Length", data.size.toString())
            .setHeader("ETag", "\"etag-v1\"")
            .setHeader("Content-Disposition", "attachment; filename=\"test.bin\"")
        if (rangeSupported) response.setHeader("Accept-Ranges", "bytes")
        return response
    }

    private fun rangeResponse(data: ByteArray, start: Long, end: Long): MockResponse {
        val slice = data.copyOfRange(start.toInt(), end.toInt() + 1)
        return MockResponse()
            .setResponseCode(206)
            .setHeader("Accept-Ranges", "bytes")
            .setHeader("Content-Range", "bytes $start-$end/${data.size}")
            .setHeader("Content-Length", slice.size.toString())
            .setBody(Buffer().write(slice))
    }

    private fun parseMetaSegments(metaText: String): List<Triple<Long, Long, Long>> {
        val root = Json.parseToJsonElement(metaText).jsonObject
        return root["segments"]!!.jsonArray.map { element ->
            val obj = element.jsonObject
            Triple(
                obj["start"]!!.jsonPrimitive.long,
                obj["end"]!!.jsonPrimitive.long,
                obj["downloaded"]!!.jsonPrimitive.long
            )
        }
    }

    @Test
    fun downloadsWithConcurrentRangeSegmentsAndVerifiesSha256() = runBlocking {
        val folder = temp.newFolder("range")
        val data = sampleData
        val expectedSha = sha256(data)
        val ranges = Collections.synchronizedList(mutableListOf<String>())
        val active = AtomicInteger(0)
        val maxActive = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") return headResponse(data)
                val range = request.getHeader("Range")
                    ?: return MockResponse().setResponseCode(200).setBody(Buffer().write(data))
                val parsed = parseRange(range)
                    ?: return MockResponse().setResponseCode(416)
                if (range != "bytes=0-0") ranges.add(range)
                val nowActive = active.incrementAndGet()
                maxActive.updateAndGet { maxOf(it, nowActive) }
                try {
                    Thread.sleep(30)
                } finally {
                    active.decrementAndGet()
                }
                return rangeResponse(data, parsed.first, parsed.second)
            }
        }
        val url = server.url("/file?token=metaSecretValue").toString()
        val log = DiagnosticLog()
        val progress = Collections.synchronizedList(mutableListOf<EngineProgress>())
        val engine = ChunkedDownloadEngine(client, allowLocalTestServer = true, diagnosticLog = log)
        val request = DownloadRequest(
            taskId = "task-range",
            url = url,
            fileName = "test.bin",
            maxThreads = 4,
            adaptiveConcurrency = false,
            segmentSizeBytes = 64L * 1024L,
            expectedSha256 = expectedSha,
            progressIntervalMs = 40L,
            workDir = folder
        )
        val result = engine.download(request) { progress.add(it) }

        assertTrue(result.supportsRange)
        assertEquals(data.size.toLong(), result.totalBytes)
        assertEquals(data.size.toLong(), result.downloadedBytes)
        assertEquals(expectedSha, result.sha256Hex)
        assertTrue(result.partFile.readBytes().contentEquals(data))
        assertEquals("test.bin", result.suggestedFileName)
        assertTrue("expected multiple range requests", ranges.size >= 2)
        assertTrue("expected concurrent range requests, max=$maxActive", maxActive.get() >= 2)
        assertEquals(8, parseMetaSegments(request.metaFile.readText()).size)
        val metaText = request.metaFile.readText()
        assertFalse(metaText.contains("metaSecretValue"))
        parseMetaSegments(metaText).forEach { (start, end, downloaded) ->
            assertEquals(end - start + 1, downloaded)
        }
        assertTrue(progress.any { it.downloadedBytes > 0L })
        assertEquals(data.size.toLong(), progress.last().downloadedBytes)
        assertFalse(log.snapshot().any { it.contains("metaSecretValue") })
    }

    @Test
    fun rejectsChecksumMismatchAndRemovesCorruptStagingFiles() = runBlocking {
        val folder = temp.newFolder("checksum")
        val data = ByteArray(64 * 1024) { index -> (index * 13).toByte() }
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") return headResponse(data)
                val parsed = parseRange(request.getHeader("Range")) ?: return MockResponse().setResponseCode(416)
                return rangeResponse(data, parsed.first, parsed.second)
            }
        }
        val request = DownloadRequest(
            taskId = "task-sha-fail",
            url = server.url("/file").toString(),
            maxThreads = 2,
            adaptiveConcurrency = false,
            segmentSizeBytes = 16L * 1024L,
            expectedSha256 = "0".repeat(64),
            workDir = folder
        )
        val error = runCatching { ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request) }.exceptionOrNull()
        assertTrue(error is DownloadException)
        assertEquals(DownloadErrorCode.CHECKSUM_MISMATCH, (error as DownloadException).code)
        assertFalse(request.partFile.exists())
        assertFalse(request.metaFile.exists())
    }

    @Test
    fun singleStreamFallbackWhenServerIgnoresRange() = runBlocking {
        val folder = temp.newFolder("single")
        val data = sampleData
        val expectedSha = sha256(data)
        val getCount = AtomicInteger(0)
        val saw206 = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") return headResponse(data, rangeSupported = true)
                getCount.incrementAndGet()
                return MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Length", data.size.toString())
                    .setBody(Buffer().write(data))
            }
        }
        val progress = Collections.synchronizedList(mutableListOf<EngineProgress>())
        val request = DownloadRequest(
            taskId = "task-single",
            url = server.url("/single").toString(),
            maxThreads = 4,
            adaptiveConcurrency = false,
            expectedSha256 = expectedSha,
            progressIntervalMs = 40L,
            workDir = folder
        )
        val result = ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request) { progress.add(it) }
        assertFalse(result.supportsRange)
        assertEquals(expectedSha, result.sha256Hex)
        assertTrue(result.partFile.readBytes().contentEquals(data))
        assertTrue(getCount.get() >= 1)
        assertEquals(0, saw206.get())
        assertFalse(request.metaFile.exists())
        assertTrue(progress.any { !it.supportsRange && it.activeThreads == 1 })
        assertEquals(data.size.toLong(), progress.last().downloadedBytes)
    }

    @Test
    fun resumesFromMetaAfterCancellationWithExactOffsetsAndSkipsCompletedSegments() = runBlocking {
        val folder = temp.newFolder("resume")
        val data = sampleData
        val expectedSha = sha256(data)
        val ranges = Collections.synchronizedList(mutableListOf<String>())
        val slow = AtomicBoolean(true)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") return headResponse(data)
                val range = request.getHeader("Range")
                    ?: return MockResponse().setResponseCode(200).setBody(Buffer().write(data))
                val parsed = parseRange(range) ?: return MockResponse().setResponseCode(416)
                if (range != "bytes=0-0") ranges.add(range)
                val slice = data.copyOfRange(parsed.first.toInt(), parsed.second.toInt() + 1)
                val response = MockResponse()
                    .setResponseCode(206)
                    .setHeader("Accept-Ranges", "bytes")
                    .setHeader("Content-Range", "bytes ${parsed.first}-${parsed.second}/${data.size}")
                    .setHeader("Content-Length", slice.size.toString())
                    .setBody(Buffer().write(slice))
                if (slow.get() && slice.size > 1) {
                    response.throttleBody(8L * 1024L, 100L, TimeUnit.MILLISECONDS)
                }
                return response
            }
        }
        val request = DownloadRequest(
            taskId = "task-resume",
            url = server.url("/resume").toString(),
            maxThreads = 2,
            adaptiveConcurrency = false,
            segmentSizeBytes = 64L * 1024L,
            slowSegmentSplitMs = 5_000L,
            expectedSha256 = expectedSha,
            progressIntervalMs = 30L,
            workDir = folder
        )
        val reached = CompletableDeferred<Unit>()
        val job = launch(Dispatchers.IO) {
            ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request) { progress ->
                if (progress.downloadedBytes >= 160L * 1024L) reached.complete(Unit)
            }
        }
        withTimeout(20_000L) { reached.await() }
        job.cancelAndJoin()

        assertTrue(request.partFile.exists())
        assertTrue(request.metaFile.exists())
        val metaSegments = parseMetaSegments(request.metaFile.readText())
        val priorDownloaded = metaSegments.sumOf { it.third }
        assertTrue(priorDownloaded in 1L until data.size.toLong())
        assertTrue(
            "expected at least one completed segment before pause",
            metaSegments.any { (start, end, downloaded) -> downloaded >= end - start + 1 }
        )

        slow.set(false)
        ranges.clear()
        val result = ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request)
        assertTrue(result.partFile.readBytes().contentEquals(data))
        assertEquals(data.size.toLong(), result.downloadedBytes)
        assertEquals(expectedSha, result.sha256Hex)

        val parsedRanges = ranges.mapNotNull { parseRange(it) }
        for ((start, end, downloaded) in metaSegments) {
            val length = end - start + 1L
            if (downloaded >= length) {
                assertTrue(
                    "completed segment $start-$end must not be requested again",
                    parsedRanges.none { (reqStart, reqEnd) -> reqStart <= end && reqEnd >= start }
                )
            } else {
                val expectedStart = start + downloaded
                assertTrue(
                    "expected resume request bytes=$expectedStart-$end, got $parsedRanges",
                    parsedRanges.any { (reqStart, reqEnd) -> reqStart == expectedStart && reqEnd == end }
                )
            }
        }
        val servedInSecondRun = parsedRanges.sumOf { (start, end) -> end - start + 1L }
        assertEquals(data.size.toLong() - priorDownloaded, servedInSecondRun)
    }

    @Test
    fun refreshesLinkOn410ReplacesHeadersAndRemovesSecretsFromLogs() = runBlocking {
        val folder = temp.newFolder("refresh")
        val data = ByteArray(128 * 1024) { index -> ((index * 17 + 3) and 0xff).toByte() }
        val newRequests = Collections.synchronizedList(mutableListOf<RecordedRequest>())
        val oldUrlPath = "/old?token=urlSecretValue"
        val newUrl = server.url("/new?sp=2048&token=refreshedUrlSecret").toString()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    request.method == "HEAD" && path.startsWith("/old") -> headResponse(data)
                    request.method == "HEAD" && path.startsWith("/new") -> headResponse(data)
                    request.method == "GET" && path.startsWith("/old") -> MockResponse().setResponseCode(410)
                    request.method == "GET" && path.startsWith("/new") -> {
                        newRequests.add(request)
                        val parsed = parseRange(request.getHeader("Range"))
                            ?: return MockResponse().setResponseCode(416)
                        rangeResponse(data, parsed.first, parsed.second)
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        var refreshCalls = 0
        var seenContext: DownloadRefreshContext? = null
        val provider = object : LinkRefreshProvider {
            override suspend fun refresh(context: DownloadRefreshContext): RefreshedLink {
                refreshCalls++
                seenContext = context
                return RefreshedLink(
                    url = newUrl,
                    headers = mapOf("X-Refreshed" to "yes", "Authorization" to "Bearer refreshedSecret"),
                    replaceHeaders = true
                )
            }
        }
        val log = DiagnosticLog()
        val sourceRef = DownloadSourceRef(PanId.QUARK, "fid-123", SourceScope.DRIVE)
        val request = DownloadRequest(
            taskId = "task-refresh",
            url = server.url(oldUrlPath).toString(),
            fileName = "expired.bin",
            headers = mapOf("Cookie" to "session=oldCookieSecret", "User-Agent" to "test-agent"),
            panId = PanId.QUARK,
            sourceRef = sourceRef,
            maxThreads = 2,
            adaptiveConcurrency = false,
            segmentSizeBytes = 64L * 1024L,
            workDir = folder
        )
        val result = ChunkedDownloadEngine(client, allowLocalTestServer = true, refreshProvider = provider, diagnosticLog = log)
            .download(request)

        assertEquals(1, refreshCalls)
        assertEquals(server.url(oldUrlPath).toString(), seenContext?.url)
        assertEquals(PanId.QUARK, seenContext?.panId)
        assertEquals(sourceRef, seenContext?.sourceRef)
        assertEquals(1, result.refreshedCount)
        assertTrue(result.partFile.readBytes().contentEquals(data))
        assertTrue(result.finalUrl.orEmpty().startsWith(server.url("/new").toString()))
        assertNotNull(result.serverSpeedCapHint)
        assertTrue(result.serverSpeedCapHint!!.contains("sp=2048"))
        assertTrue(newRequests.isNotEmpty())
        for (requestToNew in newRequests) {
            assertEquals("yes", requestToNew.getHeader("X-Refreshed"))
            assertEquals("Bearer refreshedSecret", requestToNew.getHeader("Authorization"))
            assertTrue("old cookie must be replaced", requestToNew.getHeader("Cookie") == null)
        }
        val logs = log.snapshot().joinToString("\n")
        assertFalse(logs.contains("oldCookieSecret"))
        assertFalse(logs.contains("refreshedSecret"))
        assertFalse(logs.contains("urlSecretValue"))
        assertFalse(logs.contains("refreshedUrlSecret"))
    }

    @Test
    fun backsOffOn429AndRetriesSegment() = runBlocking {
        val folder = temp.newFolder("backoff")
        val data = ByteArray(32 * 1024) { index -> ((index * 7 + 1) and 0xff).toByte() }
        val attempts = AtomicInteger(0)
        val timestamps = Collections.synchronizedList(mutableListOf<Long>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") return headResponse(data)
                val parsed = parseRange(request.getHeader("Range"))
                    ?: return MockResponse().setResponseCode(416)
                if (parsed.first == 0L && parsed.second == 0L) return rangeResponse(data, 0, 0)
                timestamps.add(System.nanoTime())
                if (attempts.incrementAndGet() == 1) {
                    return MockResponse()
                        .setResponseCode(429)
                        .setHeader("Retry-After", "0")
                        .setBody("slow down")
                }
                return rangeResponse(data, parsed.first, parsed.second)
            }
        }
        val request = DownloadRequest(
            taskId = "task-429",
            url = server.url("/limited").toString(),
            maxThreads = 2,
            adaptiveConcurrency = true,
            initialThreads = 2,
            sampleIntervalMs = 5_000L,
            segmentSizeBytes = 1024L * 1024L,
            progressIntervalMs = 40L,
            workDir = folder
        )
        val result = ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request)
        assertEquals(2, attempts.get())
        assertTrue(result.throttleCount >= 1)
        assertTrue(result.partFile.readBytes().contentEquals(data))
        assertTrue(timestamps.size >= 2)
        val gapMs = (timestamps[1] - timestamps[0]) / 1_000_000L
        assertTrue("expected backoff before retry, gapMs=$gapMs", gapMs >= 50L)
    }

    @Test
    fun splitsSlowSegmentForWorkStealingWhenIdleWorkersExist() = runBlocking {
        val folder = temp.newFolder("steal")
        val data = ByteArray(256 * 1024) { index -> ((index * 19 + 5) and 0xff).toByte() }
        val expectedSha = sha256(data)
        val ranges = Collections.synchronizedList(mutableListOf<String>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") return headResponse(data)
                val range = request.getHeader("Range")
                    ?: return MockResponse().setResponseCode(200).setBody(Buffer().write(data))
                val parsed = parseRange(range) ?: return MockResponse().setResponseCode(416)
                if (range != "bytes=0-0") ranges.add(range)
                val slice = data.copyOfRange(parsed.first.toInt(), parsed.second.toInt() + 1)
                val response = MockResponse()
                    .setResponseCode(206)
                    .setHeader("Accept-Ranges", "bytes")
                    .setHeader("Content-Range", "bytes ${parsed.first}-${parsed.second}/${data.size}")
                    .setHeader("Content-Length", slice.size.toString())
                    .setBody(Buffer().write(slice))
                response.throttleBody(8L * 1024L, 100L, TimeUnit.MILLISECONDS)
                return response
            }
        }
        val request = DownloadRequest(
            taskId = "task-steal",
            url = server.url("/steal").toString(),
            maxThreads = 4,
            adaptiveConcurrency = false,
            segmentSizeBytes = 2L * 1024L * 1024L,
            minSplitRemainingBytes = 32L * 1024L,
            slowSegmentSplitMs = 150L,
            expectedSha256 = expectedSha,
            progressIntervalMs = 30L,
            workDir = folder
        )
        val result = ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request)
        assertTrue(result.partFile.readBytes().contentEquals(data))
        assertEquals(expectedSha, result.sha256Hex)
        val parsedRanges = ranges.mapNotNull { parseRange(it) }
        assertTrue("expected work stealing into multiple ranges, got $parsedRanges", parsedRanges.size >= 2)
        assertTrue("expected a stolen tail range, got $parsedRanges", parsedRanges.any { it.first > 0L })
    }

    @Test
    fun redirectAndMirrorStripCredentialsAcrossPorts() = runBlocking {
        MockWebServer().use { target ->
            target.start()
            for (redirect in listOf(true, false)) {
                val url = target.url("/cdn").toString()
                if (redirect) repeat(3) {
                    server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", url))
                } else server.enqueue(MockResponse().setResponseCode(503))
                target.enqueue(MockResponse().setHeader("Content-Length", "3"))
                repeat(2) { target.enqueue(MockResponse().setBody("abc")) }
                val request = DownloadRequest(
                    taskId = "credentials", url = server.url("/file").toString(),
                    mirrorUrls = if (redirect) emptyList() else listOf(url),
                    headers = mapOf("Cookie" to "session=test", "Authorization" to "Basic test"),
                    workDir = temp.newFolder()
                )
                val result = ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request)
                assertEquals("abc", result.partFile.readText())
                repeat(3) {
                    val received = target.takeRequest(2, TimeUnit.SECONDS)!!
                    assertEquals(null, received.getHeader("Cookie"))
                    assertEquals(null, received.getHeader("Authorization"))
                }
            }
        }
    }

    @Test
    fun rejectsPrivateDestinationBeforeConnecting() = runBlocking {
        val request = DownloadRequest(taskId = "blocked", url = server.url("/").toString(), workDir = temp.newFolder())
        assertTrue(runCatching { ChunkedDownloadEngine(client).download(request) }.exceptionOrNull() is DownloadException)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun emptyRangeResponseFallsBackToEmptyStream() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(405))
        server.enqueue(MockResponse().setResponseCode(416).setHeader("Content-Range", "bytes */0"))
        server.enqueue(MockResponse().setBody(""))
        val request = DownloadRequest(taskId = "empty", url = server.url("/empty").toString(), workDir = temp.newFolder())
        val result = ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request)
        assertTrue(result.partFile.exists())
        assertEquals(0L, result.partFile.length())
    }

    @Test
    fun cancellationUnblocksStalledBodyRead() = runBlocking {
        server.enqueue(MockResponse().setHeader("Content-Length", "10"))
        server.enqueue(MockResponse().setBody("0123456789"))
        server.enqueue(MockResponse().setBody("0123456789").throttleBody(1, 5, TimeUnit.SECONDS))
        val started = CompletableDeferred<Unit>()
        val request = DownloadRequest(taskId = "stall", url = server.url("/stall").toString(), workDir = temp.newFolder())
        val job = launch(Dispatchers.IO) {
            ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request) {
                if (it.downloadedBytes > 0) started.complete(Unit)
            }
        }
        withTimeout(3000) { started.await() }
        kotlinx.coroutines.delay(100)
        withTimeout(1500) { job.cancelAndJoin() }
    }

    @Test
    fun rejectsInvalidTaskId() = runBlocking {
        val request = DownloadRequest(
            taskId = "../bad",
            url = server.url("/file").toString(),
            workDir = temp.newFolder("invalid")
        )
        val error = runCatching { ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request) }.exceptionOrNull()
        assertTrue(error is DownloadException)
        assertEquals(DownloadErrorCode.INVALID_INPUT, (error as DownloadException).code)
    }

    @Test
    fun truncatedPartFileRestartsFreshInsteadOfResumingWithZeros() = runBlocking {
        val folder = temp.newFolder("truncated")
        val data = sampleData
        val sha = sha256(data)
        val taskId = "task-truncated"
        val request = DownloadRequest(
            taskId = taskId,
            url = server.url("/truncated").toString(),
            maxThreads = 2,
            adaptiveConcurrency = false,
            segmentSizeBytes = 64L * 1024L,
            expectedSha256 = sha,
            progressIntervalMs = 40L,
            workDir = folder
        )
        request.metaFile.writeText(
            """{"version":1,"taskId":"$taskId","totalBytes":${data.size},"supportsRange":true,"segments":[{"index":0,"start":0,"end":${data.size - 1},"downloaded":51200}],"updatedAtEpochMs":1}"""
        )
        request.partFile.writeBytes(data.copyOfRange(0, 10 * 1024))
        val ranges = Collections.synchronizedList(mutableListOf<String>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") return headResponse(data)
                val range = request.getHeader("Range") ?: return MockResponse().setResponseCode(416)
                val parsed = parseRange(range) ?: return MockResponse().setResponseCode(416)
                if (range != "bytes=0-0") ranges.add(range)
                return rangeResponse(data, parsed.first, parsed.second)
            }
        }
        val result = ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request)
        assertTrue(result.partFile.readBytes().contentEquals(data))
        assertEquals(sha, result.sha256Hex)
        val parsedRanges = ranges.mapNotNull { parseRange(it) }
        assertTrue("truncated .part must restart from byte 0, got $parsedRanges", parsedRanges.any { it.first == 0L })
        assertEquals(data.size.toLong(), parsedRanges.sumOf { it.second - it.first + 1L })
    }

    @Test
    fun refreshesSameUrlWithNewHeadersOnlyOnceUsingRefreshEpoch() = runBlocking {
        val folder = temp.newFolder("same-url")
        val data = ByteArray(128 * 1024) { index -> ((index * 23 + 5) and 0xff).toByte() }
        val sha = sha256(data)
        val ranges = Collections.synchronizedList(mutableListOf<String>())
        val refreshCalls = AtomicInteger(0)
        val sameUrl = server.url("/same").toString()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") return headResponse(data)
                val range = request.getHeader("Range") ?: return MockResponse().setResponseCode(416)
                val parsed = parseRange(range) ?: return MockResponse().setResponseCode(416)
                if (request.getHeader("X-Fresh") != "yes") return MockResponse().setResponseCode(410)
                if (range != "bytes=0-0") ranges.add(range)
                return rangeResponse(data, parsed.first, parsed.second)
            }
        }
        val provider = object : LinkRefreshProvider {
            override suspend fun refresh(context: DownloadRefreshContext): RefreshedLink {
                refreshCalls.incrementAndGet()
                return RefreshedLink(
                    url = sameUrl,
                    headers = mapOf("X-Fresh" to "yes"),
                    replaceHeaders = true
                )
            }
        }
        val request = DownloadRequest(
            taskId = "task-same-url",
            url = sameUrl,
            fileName = "same.bin",
            maxThreads = 2,
            adaptiveConcurrency = false,
            segmentSizeBytes = 64L * 1024L,
            expectedSha256 = sha,
            progressIntervalMs = 40L,
            workDir = folder
        )
        val result = ChunkedDownloadEngine(client, allowLocalTestServer = true, refreshProvider = provider).download(request)
        assertEquals(1, refreshCalls.get())
        assertEquals(1, result.refreshedCount)
        assertTrue(result.partFile.readBytes().contentEquals(data))
        assertTrue(ranges.isNotEmpty())
    }

    @Test
    fun probe429HonorsRetryAfterAndCountsOnce() = runBlocking {
        val folder = temp.newFolder("probe-429")
        val data = ByteArray(32 * 1024) { index -> ((index * 11 + 3) and 0xff).toByte() }
        val probeAttempts = AtomicInteger(0)
        val probeTimes = Collections.synchronizedList(mutableListOf<Long>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") return MockResponse().setResponseCode(405)
                val range = request.getHeader("Range") ?: return MockResponse().setResponseCode(416)
                if (range == "bytes=0-0") {
                    probeTimes.add(System.nanoTime())
                    if (probeAttempts.incrementAndGet() == 1) {
                        return MockResponse()
                            .setResponseCode(429)
                            .setHeader("Retry-After", "0")
                            .setBody("slow down")
                    }
                    return rangeResponse(data, 0, 0)
                }
                val parsed = parseRange(range) ?: return MockResponse().setResponseCode(416)
                return rangeResponse(data, parsed.first, parsed.second)
            }
        }
        val request = DownloadRequest(
            taskId = "task-probe-429",
            url = server.url("/probe").toString(),
            maxThreads = 2,
            adaptiveConcurrency = false,
            segmentSizeBytes = 1024L * 1024L,
            maxRetriesPerSegment = 1,
            maxRefreshes = 0,
            progressIntervalMs = 40L,
            workDir = folder
        )
        val result = ChunkedDownloadEngine(client, allowLocalTestServer = true).download(request)
        assertEquals(2, probeAttempts.get())
        assertTrue(result.partFile.readBytes().contentEquals(data))
        val gapMs = (probeTimes[1] - probeTimes[0]) / 1_000_000L
        assertTrue("expected Retry-After delay, gapMs=$gapMs", gapMs >= 40L)
    }
}
