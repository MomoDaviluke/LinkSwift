package com.linkswift.core.download

import com.linkswift.core.model.DownloadTaskStatus
import com.linkswift.core.model.SegmentProgress
import com.linkswift.core.model.SegmentState
import com.linkswift.core.model.SensitiveData
import com.linkswift.core.model.ServerSpeedCapDetector
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import com.linkswift.core.model.PublicAddress
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.URLDecoder
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.max
import kotlin.math.min

@Serializable
private data class MetaSegment(
    val index: Int,
    val start: Long,
    val end: Long,
    val downloaded: Long = 0L
)

@Serializable
private data class DownloadMeta(
    val version: Int = 1,
    val taskId: String,
    val totalBytes: Long,
    val supportsRange: Boolean,
    val etag: String? = null,
    val segments: List<MetaSegment> = emptyList(),
    val updatedAtEpochMs: Long = 0L
)

private data class ProbeInfo(
    val totalBytes: Long,
    val supportsRange: Boolean,
    val etag: String?,
    val suggestedFileName: String?,
    val finalUrl: String
)

private data class ContentRangeInfo(val start: Long, val end: Long, val total: Long?)

private class SegmentRun(
    val index: Int,
    val start: Long,
    var end: Long,
    var downloaded: Long,
    var state: SegmentState = SegmentState.PENDING,
    var lastProgressAtMs: Long
) {
    var activeSinceMs: Long = lastProgressAtMs
    fun length(): Long = if (end >= start) end - start + 1 else 0L
    fun remaining(): Long = (length() - downloaded).coerceAtLeast(0L)
    fun isComplete(): Boolean = downloaded >= length()
}

private class LinkState(
    @Volatile var url: String,
    @Volatile var headers: Map<String, String>,
    @Volatile var mirrorUrls: List<String>,
    @Volatile var refreshCount: Int = 0,
    @Volatile var refreshEpoch: Int = 0
)

/**
 * Native HTTP Range download engine: probe -> adaptive multi-segment download
 * (with work stealing) -> optional SHA-256. All persistent metadata is kept in
 * an atomically replaced `.meta.json`; no URL / header secret is written there.
 */
class ChunkedDownloadEngine(
    private val httpClient: OkHttpClient,
    private val allowLocalTestServer: Boolean = false,
    private val rateLimiter: TokenBucketRateLimiter = TokenBucketRateLimiter(),
    private val refreshProvider: LinkRefreshProvider? = null,
    private val diagnosticLog: DiagnosticLog? = null,
    private val clockMs: () -> Long = System::currentTimeMillis
) {
    private fun sameOrigin(a: HttpUrl, b: HttpUrl) =
        a.scheme == b.scheme && a.host == b.host && a.port == b.port

    private fun downloadClient(request: DownloadRequest): OkHttpClient {
        val start = request.url.toHttpUrlOrNull()
        // Only an explicitly configured WebDAV endpoint may be on a private LAN.
        val local = start?.takeIf { request.panId == com.linkswift.core.model.PanId.WEBDAV }
        return httpClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .cookieJar(okhttp3.CookieJar.NO_COOKIES)
            .dns(object : okhttp3.Dns {
                override fun lookup(hostname: String): List<java.net.InetAddress> {
                    val addresses = httpClient.dns.lookup(hostname)
                    return if (allowLocalTestServer || hostname == local?.host) addresses
                    else PublicAddress.checked(addresses)
                }
            })
            .addInterceptor { chain ->
                var next = chain.request()
                for (hop in 0..8) {
                    val url = next.url
                    val blocked = when {
                        allowLocalTestServer -> false
                        local?.host == url.host -> !sameOrigin(local, url)
                        else -> PublicAddress.blocked(url.host)
                    }
                    if (url.username.isNotEmpty() || url.password.isNotEmpty() || blocked) {
                        throw IOException("下载目标不受信任")
                    }
                    val response = chain.proceed(next)
                    if (!response.isRedirect) return@addInterceptor response
                    val target = response.header("Location")?.let(url::resolve)
                    response.close()
                    if (target == null || (url.isHttps && !target.isHttps)) throw IOException("下载跳转无效")
                    next = next.newBuilder().url(target).apply {
                        if (!sameOrigin(url, target)) {
                            removeHeader("Cookie")
                            removeHeader("Authorization")
                            removeHeader("Proxy-Authorization")
                            removeHeader("Host")
                        }
                    }.build()
                }
                throw IOException("下载跳转次数过多")
            }.build()
    }

    @OptIn(kotlinx.coroutines.InternalCoroutinesApi::class)
    private suspend fun Call.cancelOnStop() =
        currentCoroutineContext()[Job]?.invokeOnCompletion(onCancelling = true) { cause ->
            if (cause != null) cancel()
        }

    suspend fun download(
        request: DownloadRequest,
        onProgress: (EngineProgress) -> Unit = {}
    ): EngineResult = withContext(Dispatchers.IO) {
        val session = Session(request, onProgress)
        try {
            session.run()
        } catch (e: CancellationException) {
            throw e
        } catch (e: DownloadException) {
            throw e
        } catch (e: IOException) {
            currentCoroutineContext().ensureActive()
            throw DownloadException(DownloadErrorCode.NETWORK, "网络请求失败，请检查连接后重试", e)
        } catch (e: Exception) {
            currentCoroutineContext().ensureActive()
            throw DownloadException(DownloadErrorCode.UNKNOWN, "下载失败，请稍后重试", e)
        }
    }

    private inner class Session(
        val request: DownloadRequest,
        val onProgress: (EngineProgress) -> Unit
    ) {
        private val client = downloadClient(request)
        private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
        private val stateLock = Any()
        private val emitLock = Any()
        private val metaLock = Any()
        private val linkMutex = Mutex()

        private lateinit var linkState: LinkState
        private var probe = ProbeInfo(0L, false, null, null, request.url)
        private var segments: MutableList<SegmentRun> = mutableListOf()
        private val queue = ArrayDeque<Int>()
        private var nextSegmentIndex = 0
        private val totalDownloaded = AtomicLong(0L)
        private val activeWorkers = AtomicInteger(0)
        private val doneSignal = CompletableDeferred<Unit>()
        private var channel: FileChannel? = null
        private var metaEnabled = false
        private var controller: AdaptiveConcurrencyController? = null
        private var gate: DynamicGate? = null
        private var lastPersistMs = 0L
        private var lastEmitNanos = 0L
        private var lastEmitBytes = 0L
        private var expectedSha: String? = null

        suspend fun run(): EngineResult {
            validateRequest()
            request.workDir.mkdirs()
            if (!request.workDir.isDirectory) {
                throw DownloadException(DownloadErrorCode.IO, "无法创建临时下载目录")
            }
            expectedSha = normalizeExpectedSha(request.expectedSha256)
            linkState = LinkState(request.url, request.headers, request.mirrorUrls)
            log("开始任务 ${request.taskId}：${SensitiveData.scrubUrl(request.url)}")

            probe = probeWithRefresh()
            log(
                "探测完成：task=${request.taskId} total=${probe.totalBytes} " +
                    "range=${probe.supportsRange} threads=${request.normalizedThreads}"
            )

            val part = if (probe.supportsRange && probe.totalBytes > 0) {
                rangeDownload()
            } else {
                metaEnabled = false
                request.metaFile.delete()
                singleStreamDownload()
            }

            val sha = if (expectedSha != null) {
                val actual = sha256Hex(part)
                if (!actual.equals(expectedSha, ignoreCase = true)) {
                    request.partFile.delete()
                    request.metaFile.delete()
                    throw DownloadException(DownloadErrorCode.CHECKSUM_MISMATCH, "SHA-256 校验失败")
                }
                actual
            } else {
                null
            }
            val finalBytes = totalDownloaded.get()
            val hint = request.serverSpeedCapHint ?: ServerSpeedCapDetector.hint(request.panId, linkState.url)
            emitProgress(force = true)
            log(
                "任务 ${request.taskId} 下载完成：bytes=$finalBytes " +
                    "range=${probe.supportsRange} refreshes=${linkState.refreshCount} " +
                    "throttles=${controller?.throttleCount() ?: 0}"
            )
            return EngineResult(
                taskId = request.taskId,
                partFile = part,
                totalBytes = if (probe.totalBytes > 0) probe.totalBytes else finalBytes,
                downloadedBytes = finalBytes,
                supportsRange = probe.supportsRange,
                sha256Hex = sha,
                refreshedCount = linkState.refreshCount,
                throttleCount = controller?.throttleCount() ?: 0,
                finalUrl = linkState.url,
                suggestedFileName = probe.suggestedFileName?.takeIf { it.isNotBlank() },
                serverSpeedCapHint = hint
            )
        }

        private fun validateRequest() {
            if (!Regex("^[A-Za-z0-9_-]{1,80}$").matches(request.taskId)) {
                throw DownloadException(DownloadErrorCode.INVALID_INPUT, "下载任务标识不合法")
            }
            if (request.url.toHttpUrlOrNull() == null) {
                throw DownloadException(DownloadErrorCode.INVALID_INPUT, "下载地址不合法")
            }
            if (request.segmentSizeBytes <= 0L) {
                throw DownloadException(DownloadErrorCode.INVALID_INPUT, "分片大小不合法")
            }
        }

        private fun normalizeExpectedSha(raw: String?): String? {
            if (raw == null || raw.isBlank()) return null
            val cleaned = raw.trim().removePrefix("sha256:").removePrefix("SHA256:").lowercase()
            if (!Regex("^[0-9a-f]{64}$").matches(cleaned)) {
                throw DownloadException(DownloadErrorCode.INVALID_INPUT, "SHA-256 校验值格式不合法")
            }
            return cleaned
        }

        private fun log(message: String) {
            diagnosticLog?.record(message)
        }

        private fun hasPendingWork(): Boolean = synchronized(stateLock) {
            queue.isNotEmpty() || segments.any { !it.isComplete() }
        }

        private fun allSegmentsComplete(): Boolean = synchronized(stateLock) {
            segments.isNotEmpty() && segments.all { it.isComplete() }
        }

        private fun signalDoneIfCompleteLocked() {
            if (segments.isNotEmpty() && segments.all { it.isComplete() }) {
                doneSignal.complete(Unit)
            }
        }

        private suspend fun tryRefresh(failedUrl: String, failedEpoch: Int, totalBytes: Long): Boolean {
            return linkMutex.withLock {
                if (linkState.refreshEpoch != failedEpoch) return@withLock true
                val current = failedUrl.toHttpUrlOrNull() ?: return@withLock false
                while (linkState.mirrorUrls.isNotEmpty()) {
                    val candidate = linkState.mirrorUrls.first()
                    linkState.mirrorUrls = linkState.mirrorUrls.drop(1)
                    val url = candidate.toHttpUrlOrNull() ?: continue
                    if (url == current || (current.isHttps && !url.isHttps) ||
                        url.username.isNotEmpty() || url.password.isNotEmpty() ||
                        (!allowLocalTestServer && PublicAddress.blocked(url.host))) continue
                    if (!sameOrigin(current, url)) {
                        linkState.headers = linkState.headers.filterKeys {
                            it.lowercase() in setOf("user-agent", "accept", "accept-encoding")
                        }
                    }
                    linkState.url = candidate
                    linkState.refreshEpoch++
                    return@withLock true
                }
                val provider = refreshProvider ?: return@withLock false
                if (linkState.refreshCount >= request.maxRefreshes) return@withLock false
                val context = DownloadRefreshContext(
                    taskId = request.taskId,
                    url = failedUrl,
                    panId = request.panId,
                    sourceRef = request.sourceRef,
                    fileName = request.fileName,
                    totalBytes = totalBytes
                )
                if (!provider.canRefresh(context)) return@withLock false
                val refreshed = try {
                    provider.refresh(context)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    throw DownloadException(
                        DownloadErrorCode.LINK_EXPIRED,
                        "下载直链已失效，自动续链失败",
                        e
                    )
                }
                val newUrl = refreshed.url.toHttpUrlOrNull()
                if (newUrl == null || (current.isHttps && !newUrl.isHttps)) {
                    throw DownloadException(DownloadErrorCode.LINK_EXPIRED, "续链返回的下载地址无效")
                }
                linkState.refreshCount += 1
                linkState.refreshEpoch += 1
                linkState.url = refreshed.url
                linkState.headers = if (refreshed.replaceHeaders) {
                    refreshed.headers
                } else {
                    if (sameOrigin(current, newUrl)) linkState.headers + refreshed.headers
                    else refreshed.headers
                }
                if (refreshed.mirrorUrls.isNotEmpty()) {
                    linkState.mirrorUrls = refreshed.mirrorUrls
                }
                log("任务 ${request.taskId} 直链续链成功（第 ${linkState.refreshCount} 次）")
                true
            }
        }

        private suspend fun probeWithRefresh(): ProbeInfo {
            var headTotal: Long? = null
            var headEtag: String? = null
            var headName: String? = null
            var headFinalUrl = linkState.url

            var headAttempts = 0
            while (true) {
                currentCoroutineContext().ensureActive()
                val (urlAtRequest, headers, epochAtRequest) = linkMutex.withLock {
                    Triple(linkState.url, linkState.headers, linkState.refreshEpoch)
                }
                val requestBuilder = baseRequestBuilder(urlAtRequest, headers).head()
                val call = client.newCall(requestBuilder.build())
                val response = try {
                    call.await()
                } catch (e: IOException) {
                    currentCoroutineContext().ensureActive()
                    break
                }
                var retry = false
                var terminal: DownloadException? = null
                response.use { resp ->
                    val code = resp.code
                    when {
                        code == 403 || code == 410 || (code in 500..599 && linkState.mirrorUrls.isNotEmpty()) -> {
                            if (tryRefresh(urlAtRequest, epochAtRequest, headTotal ?: 0L)) {
                                retry = true
                            } else {
                                terminal = DownloadException(DownloadErrorCode.LINK_EXPIRED, "HTTP $code")
                            }
                        }
                        code in 200..299 -> {
                            headTotal = resp.header("Content-Length")?.trim()?.toLongOrNull()?.takeIf { it >= 0L }
                            headEtag = resp.header("ETag")
                            headName = parseFileNameFromDisposition(resp.header("Content-Disposition"))
                            headFinalUrl = resp.request.url.toString()

                        }
                        code == 405 || code == 501 || code == 429 -> {
                            // Fall through to a Range: bytes=0-0 probe.
                        }
                        else -> {
                            terminal = DownloadException(
                                if (code == 401) DownloadErrorCode.AUTH_EXPIRED else DownloadErrorCode.HTTP_ERROR,
                                "HTTP $code"
                            )
                        }
                    }
                }
                terminal?.let { throw it }
                if (retry) {
                    headAttempts++
                    if (headAttempts > request.maxRefreshes + request.maxRetriesPerSegment) {
                        throw DownloadException(DownloadErrorCode.LINK_EXPIRED, "下载直链已失效")
                    }
                    continue
                }
                break
            }

            var rangeRetries = 0
            while (true) {
                currentCoroutineContext().ensureActive()
                val (urlAtRequest, headers, epochAtRequest) = linkMutex.withLock {
                    Triple(linkState.url, linkState.headers, linkState.refreshEpoch)
                }
                val built = baseRequestBuilder(urlAtRequest, headers)
                    .header("Range", "bytes=0-0")
                    .get()
                    .build()
                val call = client.newCall(built)
                val response = try {
                    call.await()
                } catch (e: IOException) {
                    currentCoroutineContext().ensureActive()
                    if (linkState.mirrorUrls.isNotEmpty() && tryRefresh(urlAtRequest, epochAtRequest, 0L)) continue
                    throw DownloadException(DownloadErrorCode.NETWORK, "网络请求失败，请检查连接后重试", e)
                }
                var retry = false
                var retryDelayMs = 0L
                var terminal: DownloadException? = null
                var result: ProbeInfo? = null
                response.use { resp ->
                    val code = resp.code
                    when {
                        code == 403 || code == 410 || (code in 500..599 && linkState.mirrorUrls.isNotEmpty()) -> {
                            if (tryRefresh(urlAtRequest, epochAtRequest, headTotal ?: 0L)) {
                                retry = true
                            } else {
                                terminal = DownloadException(DownloadErrorCode.LINK_EXPIRED, "HTTP $code")
                            }
                        }
                        code == 206 -> {
                            val range = parseContentRange(resp.header("Content-Range"))
                            val total = range?.total ?: headTotal
                            val supportsRange = range?.start == 0L && range.end == 0L && total != null && total > 0L
                            result = ProbeInfo(
                                totalBytes = total ?: 0L,
                                supportsRange = supportsRange,
                                etag = resp.header("ETag") ?: headEtag,
                                suggestedFileName = parseFileNameFromDisposition(resp.header("Content-Disposition")) ?: headName,
                                finalUrl = resp.request.url.toString()
                            )
                        }
                        code in 200..299 -> {
                            val total = resp.header("Content-Length")?.trim()?.toLongOrNull()?.takeIf { it >= 0L }
                                ?: headTotal
                                ?: 0L
                            result = ProbeInfo(
                                totalBytes = total,
                                supportsRange = false,
                                etag = resp.header("ETag") ?: headEtag,
                                suggestedFileName = parseFileNameFromDisposition(resp.header("Content-Disposition")) ?: headName,
                                finalUrl = resp.request.url.toString()
                            )
                        }
                        code == 416 -> {
                            if (resp.header("Content-Range")?.trim() == "bytes */0" || headTotal == 0L) {
                                result = ProbeInfo(0, false, headEtag, headName, headFinalUrl)
                            } else if (headTotal != null && headTotal!! > 0L) {
                                result = ProbeInfo(
                                    totalBytes = headTotal!!,
                                    supportsRange = false,
                                    etag = headEtag,
                                    suggestedFileName = headName,
                                    finalUrl = headFinalUrl
                                )
                            } else {
                                terminal = DownloadException(DownloadErrorCode.HTTP_ERROR, "HTTP 416")
                            }
                        }
                        code == 429 -> {
                            if (rangeRetries >= request.maxRetriesPerSegment) {
                                terminal = DownloadException(DownloadErrorCode.HTTP_ERROR, "HTTP 429")
                            } else {
                                rangeRetries++
                                retryDelayMs = parseRetryAfterMs(resp.header("Retry-After"))
                                    .coerceIn(50L, 10_000L)
                                retry = true
                            }
                        }
                        else -> {
                            terminal = DownloadException(
                                if (code == 401) DownloadErrorCode.AUTH_EXPIRED else DownloadErrorCode.HTTP_ERROR,
                                "HTTP $code"
                            )
                        }
                    }
                }
                terminal?.let { throw it }
                result?.let { return it }
                if (retry) {
                    if (retryDelayMs > 0L) delay(retryDelayMs)
                    continue
                }
                throw DownloadException(DownloadErrorCode.HTTP_ERROR, "探测下载信息失败")
            }
        }

        private suspend fun rangeDownload(): File {
            val restored = loadValidMeta()
            if (restored != null) {
                segments = restored.map { meta ->
                    val len = meta.end - meta.start + 1
                    SegmentRun(
                        index = meta.index,
                        start = meta.start,
                        end = meta.end,
                        downloaded = meta.downloaded.coerceIn(0L, len),
                        state = if (meta.downloaded >= len) SegmentState.DONE else SegmentState.PENDING,
                        lastProgressAtMs = clockMs()
                    )
                }.toMutableList()
                nextSegmentIndex = (segments.maxOfOrNull { it.index } ?: -1) + 1
                log("任务 ${request.taskId} 命中续传元数据：已完成 ${totalFromSegments()} / ${probe.totalBytes} 字节")
            } else {
                request.partFile.delete()
                request.metaFile.delete()
                val count = computeSegmentCount(probe.totalBytes)
                segments = MutableList(count) { i ->
                    val start = probe.totalBytes * i / count
                    val end = probe.totalBytes * (i + 1) / count - 1L
                    SegmentRun(i, start, end, 0L, SegmentState.PENDING, clockMs())
                }
                nextSegmentIndex = count
            }

            preparePartFile(probe.totalBytes)
            synchronized(stateLock) {
                queue.clear()
                for (seg in segments.sortedBy { it.start }) {
                    if (seg.isComplete()) {
                        seg.state = SegmentState.DONE
                    } else {
                        seg.state = SegmentState.PENDING
                        queue.addLast(seg.index)
                    }
                }
            }
            totalDownloaded.set(totalFromSegments())
            metaEnabled = true
            persistMeta()

            val initialTarget = if (request.adaptiveConcurrency) {
                AdaptiveConcurrencyController(
                    AdaptiveConcurrencyOptions(
                        enabled = true,
                        maxThreads = request.normalizedThreads,
                        initialThreads = request.initialThreads,
                        sampleIntervalMs = request.sampleIntervalMs
                    )
                ).also { controller = it }.targetThreads()
            } else {
                request.normalizedThreads
            }
            val dynamicGate = DynamicGate(initialTarget, request.normalizedThreads)
            gate = dynamicGate
            val fileChannel = FileChannel.open(
                request.partFile.toPath(),
                StandardOpenOption.CREATE,
                StandardOpenOption.READ,
                StandardOpenOption.WRITE
            )
            channel = fileChannel
            emitProgress(force = true)
            try {
                if (queue.isNotEmpty()) {
                    coroutineScope {
                        val workerJobs = List(request.normalizedThreads) { workerIndex ->
                            launch {
                                workerLoop(workerIndex, dynamicGate)
                            }
                        }
                        val monitorJob = launch {
                            monitorLoop(dynamicGate)
                        }
                        doneSignal.await()
                        monitorJob.cancelAndJoin()
                        workerJobs.forEach { it.cancelAndJoin() }
                    }
                }
            } finally {
                runCatching { fileChannel.close() }
                channel = null
                persistMeta()
            }
            if (!allSegmentsComplete()) {
                throw DownloadException(DownloadErrorCode.NETWORK, "下载未完成，请重试")
            }
            return request.partFile
        }

        private fun totalFromSegments(): Long = segments.sumOf { it.downloaded }

        private fun computeSegmentCount(totalBytes: Long): Int {
            val bySize = ceilDiv(totalBytes, request.segmentSizeBytes.coerceAtLeast(1L))
            val cap = min(1024L, max(1L, request.normalizedThreads.toLong() * 4L))
            return max(1L, min(min(bySize, totalBytes), cap)).toInt()
        }

        private fun preparePartFile(totalBytes: Long) {
            request.workDir.mkdirs()
            java.io.RandomAccessFile(request.partFile, "rw").use { raf ->
                if (raf.length() != totalBytes) raf.setLength(totalBytes)
            }
        }

        private fun loadValidMeta(): List<MetaSegment>? {
            if (!request.partFile.exists() || !request.metaFile.exists()) return null
            if (request.partFile.length() != probe.totalBytes) return null
            val text = try {
                request.metaFile.readText(Charsets.UTF_8)
            } catch (_: Exception) {
                return null
            }
            val meta = try {
                json.decodeFromString(DownloadMeta.serializer(), text)
            } catch (_: Exception) {
                return null
            }
            if (meta.version != 1 || meta.taskId != request.taskId) return null
            if (!meta.supportsRange || !probe.supportsRange) return null
            if (meta.totalBytes != probe.totalBytes) return null
            if (meta.etag != null && probe.etag != null && meta.etag != probe.etag) return null
            val list = meta.segments.sortedBy { it.start }
            if (list.isEmpty()) return null
            if (list.first().start != 0L || list.last().end != probe.totalBytes - 1L) return null
            var expectedStart = 0L
            for (seg in list) {
                if (seg.index < 0 || seg.start > seg.end) return null
                if (seg.start != expectedStart) return null
                val len = seg.end - seg.start + 1
                if (seg.downloaded < 0L || seg.downloaded > len) return null
                expectedStart = seg.end + 1
            }
            return list
        }

        private suspend fun workerLoop(workerIndex: Int, dynamicGate: DynamicGate) {
            val stagger = controller?.staggerDelayMs(workerIndex) ?: 0L
            if (stagger > 0L) delay(stagger)
            while (currentCoroutineContext().isActive && !doneSignal.isCompleted) {
                dynamicGate.acquire()
                val index = synchronized(stateLock) { queue.removeFirstOrNull() }
                if (index == null) {
                    dynamicGate.release()
                    if (allSegmentsComplete()) {
                        synchronized(stateLock) { signalDoneIfCompleteLocked() }
                        break
                    }
                    delay(20L)
                    continue
                }
                activeWorkers.incrementAndGet()
                try {
                    processSegment(index, dynamicGate)
                } finally {
                    activeWorkers.decrementAndGet()
                    dynamicGate.release()
                }
            }
        }

        private suspend fun processSegment(segIndex: Int, dynamicGate: DynamicGate) {
            var attempt = 0
            while (true) {
                currentCoroutineContext().ensureActive()
                val offset: Long
                val end: Long
                var alreadyDone = false
                synchronized(stateLock) {
                    val seg = segments.first { it.index == segIndex }
                    if (seg.downloaded >= seg.length()) {
                        seg.state = SegmentState.DONE
                        signalDoneIfCompleteLocked()
                        alreadyDone = true
                    } else {
                        seg.state = SegmentState.ACTIVE
                        val now = clockMs()
                        seg.lastProgressAtMs = now
                        seg.activeSinceMs = now
                    }
                    offset = seg.start + seg.downloaded
                    end = seg.end
                }
                if (alreadyDone) return

                val (urlAtRequest, headers, epochAtRequest) = linkMutex.withLock {
                    Triple(linkState.url, linkState.headers, linkState.refreshEpoch)
                }
                val built = baseRequestBuilder(urlAtRequest, headers)
                    .header("Range", "bytes=$offset-$end")
                    .get()
                    .build()
                val call = client.newCall(built)
                val cancelHandle = call.cancelOnStop()
                var response: Response? = null
                var continueLoop = false
                var returnFromSegment = false
                var retryDelayMs = 0L
                try {
                    response = call.await()
                    val code = response.code
                    when {
                        code == 206 || code == 200 -> {
                            if (code == 200 && offset > 0L) {
                                throw DownloadException(DownloadErrorCode.HTTP_ERROR, "服务端未按 Range 返回分片")
                            }
                            if (code == 206) {
                                val range = parseContentRange(response.header("Content-Range"))
                                if (range != null && range.start != offset) {
                                    throw DownloadException(DownloadErrorCode.HTTP_ERROR, "服务端返回的 Range 偏移不匹配")
                                }
                            }
                            val body = response.body
                                ?: throw DownloadException(DownloadErrorCode.HTTP_ERROR, "服务端返回空响应")
                            val input = body.byteStream()
                            val buffer = ByteArray(READ_BUFFER_BYTES)
                            while (true) {
                                currentCoroutineContext().ensureActive()
                                var done = false
                                val curOffset: Long
                                val curEnd: Long
                                synchronized(stateLock) {
                                    val seg = segments.first { it.index == segIndex }
                                    if (seg.downloaded >= seg.length()) {
                                        seg.state = SegmentState.DONE
                                        signalDoneIfCompleteLocked()
                                        done = true
                                    }
                                    curOffset = seg.start + seg.downloaded
                                    curEnd = seg.end
                                }
                                if (done || curOffset > curEnd) break
                                val toRead = min(buffer.size.toLong(), curEnd - curOffset + 1L).toInt()
                                val read = input.read(buffer, 0, toRead)
                                if (read < 0) break
                                if (read == 0) continue
                                rateLimiter.acquire(read.toLong())
                                currentCoroutineContext().ensureActive()
                                val writeOffset: Long
                                val allowed: Int
                                synchronized(stateLock) {
                                    val seg = segments.first { it.index == segIndex }
                                    writeOffset = seg.start + seg.downloaded
                                    val remainingEnd = seg.end
                                    allowed = min(read.toLong(), remainingEnd - writeOffset + 1L)
                                        .coerceAtLeast(0L)
                                        .toInt()
                                }
                                if (allowed <= 0) continue
                                val fileChannel = channel
                                    ?: throw DownloadException(DownloadErrorCode.IO, "下载文件已关闭")
                                writeFully(fileChannel, buffer, allowed, writeOffset)
                                var completed = false
                                synchronized(stateLock) {
                                    val seg = segments.first { it.index == segIndex }
                                    seg.downloaded = min(seg.length(), seg.downloaded + allowed)
                                    seg.lastProgressAtMs = clockMs()
                                    if (seg.downloaded >= seg.length()) {
                                        seg.state = SegmentState.DONE
                                        completed = true
                                        signalDoneIfCompleteLocked()
                                    }
                                }
                                totalDownloaded.addAndGet(allowed.toLong())
                                maybePersistMeta()
                                if (completed) break
                            }
                            var complete = false
                            synchronized(stateLock) {
                                val seg = segments.first { it.index == segIndex }
                                if (seg.downloaded >= seg.length()) {
                                    seg.state = SegmentState.DONE
                                    signalDoneIfCompleteLocked()
                                    complete = true
                                } else {
                                    seg.state = SegmentState.PENDING
                                }
                            }
                            if (complete) {
                                returnFromSegment = true
                            } else {
                                attempt += 1
                                if (attempt > request.maxRetriesPerSegment) {
                                    throw DownloadException(DownloadErrorCode.NETWORK, "下载连接提前中断")
                                }
                                retryDelayMs = backoffMs(attempt)
                                continueLoop = true
                            }
                        }
                        code == 403 || code == 410 || (code in 500..599 && linkState.mirrorUrls.isNotEmpty()) -> {
                            val refreshed = tryRefresh(urlAtRequest, epochAtRequest, probe.totalBytes)
                            if (refreshed) {
                                attempt += 1
                                if (attempt > request.maxRetriesPerSegment + request.maxRefreshes) {
                                    throw DownloadException(DownloadErrorCode.LINK_EXPIRED, "HTTP $code")
                                }
                                continueLoop = true
                            } else {
                                throw DownloadException(DownloadErrorCode.LINK_EXPIRED, "HTTP $code")
                            }
                        }
                        code == 429 -> {
                            if (attempt >= request.maxRetriesPerSegment) {
                                throw DownloadException(DownloadErrorCode.HTTP_ERROR, "HTTP 429")
                            }
                            val retryAfterMs = parseRetryAfterMs(response.header("Retry-After"))
                            controller?.onSignal(ConcurrencyEvent.Throttle(retryAfterMs))?.let {
                                dynamicGate.setTarget(it)
                            }
                            log("任务 ${request.taskId} 收到 HTTP 429，退避 ${retryAfterMs.coerceIn(50L, 10_000L)}ms")
                            attempt += 1
                            retryDelayMs = retryAfterMs.coerceIn(50L, 10_000L)
                            continueLoop = true
                        }
                        else -> {
                            throw DownloadException(
                                if (code == 401) DownloadErrorCode.AUTH_EXPIRED else DownloadErrorCode.HTTP_ERROR,
                                "HTTP $code"
                            )
                        }
                    }
                } catch (e: IOException) {
                    currentCoroutineContext().ensureActive()
                    if (linkState.mirrorUrls.isNotEmpty() && tryRefresh(urlAtRequest, epochAtRequest, probe.totalBytes)) continue
                    if (attempt >= request.maxRetriesPerSegment) {
                        throw DownloadException(DownloadErrorCode.NETWORK, "网络请求失败，请检查连接后重试", e)
                    }
                    attempt += 1
                    controller?.onSignal(ConcurrencyEvent.ResetStorm)?.let { dynamicGate.setTarget(it) }
                    retryDelayMs = backoffMs(attempt)
                    continueLoop = true
                } finally {
                    cancelHandle?.dispose()
                    runCatching { response?.close() }
                }
                if (returnFromSegment) return
                if (continueLoop) {
                    if (retryDelayMs > 0L) delay(retryDelayMs)
                    continue
                }
            }
        }

        private suspend fun singleStreamDownload(): File {
            request.partFile.delete()
            request.metaFile.delete()
            var attempt = 0
            var lastEmitMs = 0L
            var lastEmitBytes = 0L
            while (true) {
                currentCoroutineContext().ensureActive()
                val (urlAtRequest, headers, epochAtRequest) = linkMutex.withLock {
                    Triple(linkState.url, linkState.headers, linkState.refreshEpoch)
                }
                val built = baseRequestBuilder(urlAtRequest, headers).get().build()
                val call = client.newCall(built)
                val cancelHandle = call.cancelOnStop()
                var response: Response? = null
                try {
                    response = call.await()
                    val code = response.code
                    if (code == 403 || code == 410 || (code in 500..599 && linkState.mirrorUrls.isNotEmpty())) {
                        if (tryRefresh(urlAtRequest, epochAtRequest, probe.totalBytes)) {
                            attempt += 1
                            if (attempt > request.maxRetriesPerSegment + request.maxRefreshes) {
                                throw DownloadException(DownloadErrorCode.LINK_EXPIRED, "HTTP $code")
                            }
                            continue
                        }
                        throw DownloadException(DownloadErrorCode.LINK_EXPIRED, "HTTP $code")
                    }
                    if (code == 429) {
                        if (attempt >= request.maxRetriesPerSegment) {
                            throw DownloadException(DownloadErrorCode.HTTP_ERROR, "HTTP 429")
                        }
                        val waitMs = parseRetryAfterMs(response.header("Retry-After"))
                        controller?.onSignal(ConcurrencyEvent.Throttle(waitMs))
                        log("任务 ${request.taskId} 收到 HTTP 429，退避 ${waitMs.coerceIn(50L, 10_000L)}ms")
                        attempt += 1
                        delay(waitMs.coerceIn(50L, 10_000L))
                        continue
                    }
                    if (code !in 200..299) {
                        throw DownloadException(
                            if (code == 401) DownloadErrorCode.AUTH_EXPIRED else DownloadErrorCode.HTTP_ERROR,
                            "HTTP $code"
                        )
                    }
                    val body = response.body
                        ?: throw DownloadException(DownloadErrorCode.HTTP_ERROR, "服务端返回空响应")
                    val headerTotal = body.contentLength().takeIf { it >= 0L }
                    if (headerTotal != null && headerTotal > 0L && probe.totalBytes <= 0L) {
                        probe = probe.copy(totalBytes = headerTotal)
                    }
                    totalDownloaded.set(0L)
                    var written = 0L
                    FileOutputStream(request.partFile, false).use { output ->
                        val input = body.byteStream()
                        val buffer = ByteArray(READ_BUFFER_BYTES)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read == 0) continue
                            rateLimiter.acquire(read.toLong())
                            currentCoroutineContext().ensureActive()
                            output.write(buffer, 0, read)
                            written += read
                            totalDownloaded.set(written)
                            val nowMs = clockMs()
                            if (nowMs - lastEmitMs >= request.progressIntervalMs.coerceAtLeast(30L)) {
                                val dtMs = (nowMs - lastEmitMs).coerceAtLeast(1L)
                                val speed = if (lastEmitMs == 0L) 0L else ((written - lastEmitBytes) * 1000L / dtMs).coerceAtLeast(0L)
                                lastEmitMs = nowMs
                                lastEmitBytes = written
                                emitSingleStreamProgress(written, speed, force = true)
                            }
                        }
                        output.flush()
                    }
                    emitSingleStreamProgress(written, 0L, force = true)
                    return request.partFile
                } catch (e: IOException) {
                    currentCoroutineContext().ensureActive()
                    if (linkState.mirrorUrls.isNotEmpty() && tryRefresh(urlAtRequest, epochAtRequest, probe.totalBytes)) continue
                    if (attempt >= request.maxRetriesPerSegment) {
                        throw DownloadException(DownloadErrorCode.NETWORK, "网络请求失败，请检查连接后重试", e)
                    }
                    attempt += 1
                    controller?.onSignal(ConcurrencyEvent.ResetStorm)
                    delay(backoffMs(attempt))
                    continue
                } finally {
                    cancelHandle?.dispose()
                    runCatching { response?.close() }
                }
            }
        }

        private fun emitSingleStreamProgress(downloaded: Long, speed: Long, force: Boolean) {
            synchronized(emitLock) {
                onProgress(
                    EngineProgress(
                        taskId = request.taskId,
                        downloadedBytes = downloaded,
                        totalBytes = probe.totalBytes,
                        speedBps = speed,
                        activeThreads = 1,
                        targetThreads = 1,
                        throttleCount = controller?.throttleCount() ?: 0,
                        supportsRange = false,
                        segments = emptyList(),
                        finalUrl = linkState.url,
                        refreshedCount = linkState.refreshCount,
                        phase = DownloadTaskStatus.DOWNLOADING,
                        serverSpeedCapHint = request.serverSpeedCapHint
                            ?: ServerSpeedCapDetector.hint(request.panId, linkState.url)
                    )
                )
            }
        }

        private suspend fun monitorLoop(dynamicGate: DynamicGate) {
            var lastBytes = totalDownloaded.get()
            var lastNanos = System.nanoTime()
            val tickMs = request.progressIntervalMs.coerceIn(30L, 500L)
            while (currentCoroutineContext().isActive && !doneSignal.isCompleted) {
                delay(tickMs)
                if (doneSignal.isCompleted) break
                val nowNanos = System.nanoTime()
                val nowMs = clockMs()
                val total = totalDownloaded.get()
                val deltaBytes = (total - lastBytes).coerceAtLeast(0L)
                val deltaNanos = (nowNanos - lastNanos).coerceAtLeast(1L)
                val instantSpeed = deltaBytes.toDouble() * 1_000_000_000.0 / deltaNanos.toDouble()
                lastBytes = total
                lastNanos = nowNanos
                val activeController = controller
                if (activeController != null) {
                    val target = activeController.onSample(
                        totalBytesPerSec = instantSpeed,
                        activeWorkers = activeWorkers.get(),
                        hasPendingWork = hasPendingWork(),
                        speedLimited = rateLimiter.isLimited,
                        hasRecentProgress = deltaBytes > 0L
                    )
                    dynamicGate.setTarget(target)
                }
                maybeSplitSlowSegments(nowMs, dynamicGate)
                emitProgress(force = true, instantSpeed = instantSpeed.toLong())
            }
        }

        private fun maybeSplitSlowSegments(nowMs: Long, dynamicGate: DynamicGate) {
            if (request.normalizedThreads < 2) return
            val minSplitRemaining = maxOf(request.minSplitRemainingBytes, READ_BUFFER_BYTES * 2L)
            var split = false
            synchronized(stateLock) {
                if (queue.isNotEmpty()) return
                if (activeWorkers.get() >= dynamicGate.currentTarget()) return
                val candidate = segments.asSequence()
                    .filter { it.state == SegmentState.ACTIVE }
                    .filter { it.remaining() > minSplitRemaining }
                    .filter { nowMs - it.activeSinceMs >= request.slowSegmentSplitMs }
                    .maxByOrNull { it.remaining() }
                    ?: return
                val currentOffset = candidate.start + candidate.downloaded
                val remaining = candidate.end - currentOffset + 1L
                val splitAt = currentOffset + remaining / 2L - 1L
                if (splitAt < currentOffset || splitAt >= candidate.end) return
                val oldEnd = candidate.end
                candidate.end = splitAt
                val stolen = SegmentRun(
                    index = nextSegmentIndex++,
                    start = splitAt + 1L,
                    end = oldEnd,
                    downloaded = 0L,
                    state = SegmentState.PENDING,
                    lastProgressAtMs = nowMs
                )
                segments.add(stolen)
                queue.addLast(stolen.index)
                split = true
            }
            if (split) {
                persistMeta()
                log("任务 ${request.taskId} 慢分片拆半窃取")
            }
        }

        private fun emitProgress(force: Boolean, instantSpeed: Long? = null) {
            val nowNanos = System.nanoTime()
            synchronized(emitLock) {
                if (!force && lastEmitNanos != 0L && nowNanos - lastEmitNanos < 50_000_000L) return
                val total = totalDownloaded.get()
                val speed = instantSpeed ?: run {
                    val dt = (nowNanos - lastEmitNanos).coerceAtLeast(1L)
                    if (lastEmitNanos == 0L) 0L else ((total - lastEmitBytes).coerceAtLeast(0L) * 1_000_000_000L / dt)
                }
                lastEmitNanos = nowNanos
                lastEmitBytes = total
                val snapshot = synchronized(stateLock) {
                    segments.sortedBy { it.start }.map {
                        SegmentProgress(it.index, it.start, it.end, it.downloaded, it.state)
                    }
                }
                onProgress(
                    EngineProgress(
                        taskId = request.taskId,
                        downloadedBytes = total,
                        totalBytes = probe.totalBytes,
                        speedBps = speed.coerceAtLeast(0L),
                        activeThreads = activeWorkers.get(),
                        targetThreads = gate?.currentTarget() ?: request.normalizedThreads,
                        throttleCount = controller?.throttleCount() ?: 0,
                        supportsRange = probe.supportsRange,
                        segments = snapshot,
                        finalUrl = linkState.url,
                        refreshedCount = linkState.refreshCount,
                        phase = DownloadTaskStatus.DOWNLOADING,
                        serverSpeedCapHint = request.serverSpeedCapHint
                            ?: ServerSpeedCapDetector.hint(request.panId, linkState.url)
                    )
                )
            }
        }

        private fun maybePersistMeta() {
            if (!metaEnabled) return
            synchronized(metaLock) {
                val now = clockMs()
                if (now - lastPersistMs >= META_PERSIST_INTERVAL_MS) {
                    lastPersistMs = now
                    persistMetaLocked()
                }
            }
        }

        private fun persistMeta() {
            if (!metaEnabled) return
            synchronized(metaLock) {
                persistMetaLocked()
            }
        }

        private fun persistMetaLocked() {
            val snapshot = synchronized(stateLock) {
                segments.sortedBy { it.start }.map {
                    MetaSegment(it.index, it.start, it.end, it.downloaded)
                }
            }
            val meta = DownloadMeta(
                taskId = request.taskId,
                totalBytes = probe.totalBytes,
                supportsRange = probe.supportsRange,
                etag = probe.etag,
                segments = snapshot,
                updatedAtEpochMs = clockMs()
            )
            try {
                request.workDir.mkdirs()
                val text = json.encodeToString(DownloadMeta.serializer(), meta)
                atomicWriteText(request.metaFile, text)
                lastPersistMs = clockMs()
            } catch (e: IOException) {
                log("任务 ${request.taskId} 写入续传元数据失败")
            }
        }

        private fun backoffMs(attempt: Int): Long = min(1_000L, 100L * attempt.coerceAtLeast(1))
    }

    private fun baseRequestBuilder(url: String, headers: Map<String, String>): Request.Builder {
        val builder = Request.Builder().url(url)
        for ((key, value) in headers) {
            if (key.equals("Range", ignoreCase = true) || key.equals("If-Range", ignoreCase = true)) continue
            builder.header(key, value)
        }
        return builder
    }

    private suspend fun Call.await(): Response = suspendCancellableCoroutine { continuation ->
        continuation.invokeOnCancellation { runCatching { cancel() } }
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (continuation.isActive) continuation.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                if (continuation.isActive) {
                    continuation.resume(response)
                } else {
                    runCatching { response.close() }
                }
            }
        })
    }

    private fun parseContentRange(header: String?): ContentRangeInfo? {
        if (header.isNullOrBlank()) return null
        val match = Regex("bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)", RegexOption.IGNORE_CASE).find(header) ?: return null
        val start = match.groupValues[1].toLongOrNull() ?: return null
        val end = match.groupValues[2].toLongOrNull() ?: return null
        val totalRaw = match.groupValues[3]
        val total = if (totalRaw == "*") null else totalRaw.toLongOrNull()
        if (start < 0 || end < start) return null
        if (total != null && (total <= 0 || end >= total)) return null
        return ContentRangeInfo(start, end, total)
    }

    private fun parseRetryAfterMs(raw: String?): Long {
        val seconds = raw?.trim()?.toLongOrNull() ?: return 1_000L
        return (seconds * 1000L).coerceAtLeast(0L)
    }

    private fun parseFileNameFromDisposition(header: String?): String? {
        if (header.isNullOrBlank()) return null
        val star = Regex("filename\\*\\s*=\\s*UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(header)
        val raw = star?.groupValues?.get(1)?.trim()
            ?: Regex("filename\\s*=\\s*\"?([^\";]+)\"?", RegexOption.IGNORE_CASE).find(header)?.groupValues?.get(1)?.trim()
            ?: return null
        val decoded = try {
            URLDecoder.decode(raw.replace("+", "%2B"), Charsets.UTF_8.name())
        } catch (_: Exception) {
            raw
        }
        return decoded.replace(Regex("[\\x00-\\x1f\\x7f/\\\\]"), "").trim().takeIf { it.isNotEmpty() }
    }

    private fun writeFully(channel: FileChannel, buffer: ByteArray, length: Int, position: Long) {
        var written = 0
        while (written < length) {
            val slice = ByteBuffer.wrap(buffer, written, length - written)
            val n = channel.write(slice, position + written)
            if (n <= 0) {
                Thread.yield()
                continue
            }
            written += n
        }
    }

    private fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (read > 0) digest.update(buffer, 0, read)
            }
        }
        val bytes = digest.digest()
        val hex = CharArray(bytes.size * 2)
        val digits = "0123456789abcdef"
        for (i in bytes.indices) {
            val value = bytes[i].toInt() and 0xff
            hex[i * 2] = digits[value ushr 4]
            hex[i * 2 + 1] = digits[value and 0x0f]
        }
        return String(hex)
    }

    private fun atomicWriteText(file: File, text: String) {
        val parent = file.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val temp = File(parent, "${file.name}.tmp.${System.nanoTime()}")
        try {
            temp.writeText(text, Charsets.UTF_8)
            try {
                Files.move(
                    temp.toPath(),
                    file.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE
                )
            } catch (_: Exception) {
                Files.move(temp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } finally {
            if (temp.exists()) temp.delete()
        }
    }

    private fun ceilDiv(a: Long, b: Long): Long = if (a <= 0L) 0L else (a + b - 1L) / b

    private class DynamicGate(initialTarget: Int, private val maxPermits: Int) {
        private val lock = Any()
        private var target: Int = initialTarget.coerceIn(1, maxPermits)
        private var available: Int = target
        private val waiters = ArrayDeque<CompletableDeferred<Unit>>()

        suspend fun acquire() {
            val waiter: CompletableDeferred<Unit>? = synchronized(lock) {
                if (available > 0) {
                    available -= 1
                    null
                } else {
                    CompletableDeferred<Unit>().also { waiters.addLast(it) }
                }
            }
            if (waiter == null) return
            try {
                waiter.await()
            } catch (e: CancellationException) {
                synchronized(lock) {
                    if (waiter.isCompleted) {
                        available += 1
                        dispatchLocked()
                    } else {
                        waiters.remove(waiter)
                    }
                }
                throw e
            }
        }

        fun release() {
            synchronized(lock) {
                available += 1
                dispatchLocked()
            }
        }

        fun setTarget(newTarget: Int) {
            synchronized(lock) {
                val clamped = newTarget.coerceIn(1, maxPermits)
                available += clamped - target
                target = clamped
                dispatchLocked()
            }
        }

        fun currentTarget(): Int = synchronized(lock) { target }

        private fun dispatchLocked() {
            while (available > 0 && waiters.isNotEmpty()) {
                val waiter = waiters.removeFirst()
                if (waiter.isCompleted) continue
                available -= 1
                waiter.complete(Unit)
            }
        }
    }

    private companion object {
        const val READ_BUFFER_BYTES = 64 * 1024
        const val META_PERSIST_INTERVAL_MS = 300L
    }
}
