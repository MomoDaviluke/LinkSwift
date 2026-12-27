package com.linkswift.core.download

import android.annotation.SuppressLint
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import com.linkswift.core.model.AppSettings
import com.linkswift.core.model.DownloadSourceRef
import com.linkswift.core.model.DownloadTask
import com.linkswift.core.model.DownloadTaskStatus
import com.linkswift.core.model.DownloadTelemetry
import com.linkswift.core.model.PanAccelerationPolicies
import com.linkswift.core.model.PanId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID

fun interface NetworkGate {
    fun isWifiConnected(): Boolean
}

class AndroidNetworkGate(context: Context) : NetworkGate {
    private val appContext = context.applicationContext

    @SuppressLint("MissingPermission")
    override fun isWifiConnected(): Boolean {
        val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return false
        return try {
            val network = cm.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(network) ?: return false
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        } catch (_: Exception) {
            false
        }
    }
}

/** Injected by the app (wraps SecretCodec) so persisted task headers are encrypted at rest. */
interface DownloadPayloadCipher {
    fun encode(plaintext: String): String
    fun decode(encoded: String): String?
}

data class EnqueueDownloadRequest(
    val url: String,
    val fileName: String = "download",
    val headers: Map<String, String> = emptyMap(),
    val mirrorUrls: List<String> = emptyList(),
    val panId: PanId? = null,
    val sourceRef: DownloadSourceRef? = null,
    val threads: Int? = null,
    val serverSpeedCapHint: String? = null,
    val relativeSubdir: String? = null,
    val expectedSha256: String? = null
)

@Serializable
private data class PersistedTaskEnvelope(
    val version: Int = 1,
    val payload: String
)

/**
 * Queue owner: atomic task persistence, StateFlow telemetry, Wi-Fi-only gate,
 * global token bucket rate control, engine launch / pause / resume / cancel and
 * final MediaStore export. Singleton per application process.
 */
class DownloadManager private constructor(
    private val taskFile: File,
    private val exporter: DownloadExporter,
    private val okHttpClient: OkHttpClient,
    private val rateLimiter: TokenBucketRateLimiter,
    initialSettings: AppSettings,
    private val linkRefreshProvider: LinkRefreshProvider? = null,
    private val diagnosticLog: DiagnosticLog? = null,
    private val notifier: DownloadNotifier? = null,
    private val payloadCipher: DownloadPayloadCipher? = null,
    private val networkGate: NetworkGate,
    private val ioDispatcher: CoroutineDispatcher,
    private val clockMs: () -> Long,
    private val allowLocalTestServer: Boolean = false,
    private val connectivityManager: ConnectivityManager?
) {
    constructor(
        context: Context,
        okHttpClient: OkHttpClient,
        rateLimiter: TokenBucketRateLimiter,
        initialSettings: AppSettings = AppSettings(),
        linkRefreshProvider: LinkRefreshProvider? = null,
        diagnosticLog: DiagnosticLog? = null,
        notifier: DownloadNotifier? = null,
        payloadCipher: DownloadPayloadCipher? = null,
        networkGate: NetworkGate = AndroidNetworkGate(context),
        ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
        clockMs: () -> Long = System::currentTimeMillis,
        exporter: DownloadExporter? = null
    ) : this(
        taskFile = File(context.applicationContext.filesDir, "download-tasks.json"),
        exporter = exporter ?: DownloadExportManager(context.applicationContext),
        okHttpClient = okHttpClient,
        rateLimiter = rateLimiter,
        initialSettings = initialSettings,
        linkRefreshProvider = linkRefreshProvider,
        diagnosticLog = diagnosticLog,
        notifier = notifier,
        payloadCipher = payloadCipher,
        networkGate = networkGate,
        ioDispatcher = ioDispatcher,
        clockMs = clockMs,
        connectivityManager = context.applicationContext.getSystemService(
            Context.CONNECTIVITY_SERVICE
        ) as? ConnectivityManager
    )

    internal constructor(
        taskFile: File,
        exporter: DownloadExporter,
        okHttpClient: OkHttpClient,
        rateLimiter: TokenBucketRateLimiter,
        initialSettings: AppSettings = AppSettings(),
        linkRefreshProvider: LinkRefreshProvider? = null,
        diagnosticLog: DiagnosticLog? = null,
        notifier: DownloadNotifier? = null,
        payloadCipher: DownloadPayloadCipher? = null,
        networkGate: NetworkGate = NetworkGate { true },
        ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
        clockMs: () -> Long = System::currentTimeMillis
    ) : this(
        taskFile = taskFile,
        exporter = exporter,
        okHttpClient = okHttpClient,
        rateLimiter = rateLimiter,
        initialSettings = initialSettings,
        linkRefreshProvider = linkRefreshProvider,
        diagnosticLog = diagnosticLog,
        notifier = notifier,
        payloadCipher = payloadCipher,
        networkGate = networkGate,
        ioDispatcher = ioDispatcher,
        clockMs = clockMs,
        allowLocalTestServer = true,
        connectivityManager = null
    )

    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; prettyPrint = true }
    private val stateLock = Any()
    private val persistMutex = Mutex()
    private val scheduleMutex = Mutex()
    private val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
    private val tasks = LinkedHashMap<String, DownloadTask>()
    private val jobs = mutableMapOf<String, Job>()
    private val pauseRequested = mutableSetOf<String>()
    private val cancelRequested = mutableSetOf<String>()
    private val _tasks = MutableStateFlow<List<DownloadTask>>(emptyList())
    private val _telemetry = MutableStateFlow(DownloadTelemetry())
    private var settings: AppSettings = initialSettings.normalized()
    private var lastPersistMs = 0L
    private var started = false

    val tasksFlow: StateFlow<List<DownloadTask>> = _tasks.asStateFlow()
    val telemetry: StateFlow<DownloadTelemetry> = _telemetry.asStateFlow()

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            scope.launch { schedule() }
        }

        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            scope.launch { schedule() }
        }
    }

    init {
        loadTasksFromDisk()
        applyRateLimit()
        publish()
        registerNetworkCallback()
    }

    fun start() {
        synchronized(stateLock) {
            if (started) return
            started = true
        }
        scope.launch { schedule() }
    }

    fun updateSettings(newSettings: AppSettings) {
        val normalized = newSettings.normalized()
        synchronized(stateLock) { settings = normalized }
        applyRateLimit()
        if (!normalized.wifiOnly) scope.launch { schedule() }
    }

    fun enqueue(input: EnqueueDownloadRequest): DownloadTask {
        val url = input.url.trim()
        if (!url.startsWith("http://", ignoreCase = true) && !url.startsWith("https://", ignoreCase = true)) {
            throw IllegalArgumentException("下载链接仅支持 http:// 或 https://")
        }
        val currentSettings = synchronized(stateLock) { settings }
        val panId = input.panId
        val effectiveThreads = PanAccelerationPolicies.targetThreads(
            panId = panId,
            fallbackDefaultThreads = currentSettings.defaultThreads,
            requestedThreads = input.threads
        )
        val effectiveHeaders = PanAccelerationPolicies.applyHeaderDefaults(input.headers, panId)
        val safeName = DownloadFileNames.sanitize(input.fileName.ifBlank { deriveFileName(url) })
        val safeSubdir = DownloadFileNames.sanitizeRelativeSubdir(input.relativeSubdir)
        val now = clockMs()
        val task = DownloadTask(
            id = UUID.randomUUID().toString(),
            url = url,
            fileName = safeName,
            headers = effectiveHeaders,
            panId = panId,
            sourceRef = input.sourceRef,
            mirrorUrls = input.mirrorUrls,
            expectedSha256 = input.expectedSha256,
            status = DownloadTaskStatus.QUEUED,
            threads = effectiveThreads,
            serverSpeedCapHint = input.serverSpeedCapHint ?: com.linkswift.core.model.ServerSpeedCapDetector.hint(panId, url),
            relativeSubdir = safeSubdir,
            createdAtEpochMs = now,
            updatedAtEpochMs = now
        )
        synchronized(stateLock) { tasks[task.id] = task }
        publish()
        persistIfDue(force = true)
        scope.launch { schedule() }
        return task
    }

    fun pause(id: String) {
        var jobToCancel: Job? = null
        var stateChangedImmediately = false
        synchronized(stateLock) {
            val task = tasks[id] ?: return
            if (task.isFinished) return
            val job = jobs[id]
            if (job != null) {
                pauseRequested.add(id)
                jobToCancel = job
            } else {
                if (task.status == DownloadTaskStatus.PAUSED) return
                tasks[id] = task.copy(
                    status = DownloadTaskStatus.PAUSED,
                    speedBps = 0L,
                    activeThreads = 0,
                    updatedAtEpochMs = clockMs()
                )
                stateChangedImmediately = true
            }
        }
        if (stateChangedImmediately) {
            publish()
            persistIfDue(force = true)
        }
        jobToCancel?.let { job ->
            job.cancel()
            scope.launch(ioDispatcher) {
                runCatching { job.join() }
                finishPausedJob(id, job)
            }
        }
    }

    fun resume(id: String) {
        var changed = false
        synchronized(stateLock) {
            val task = tasks[id] ?: return
            if (task.status == DownloadTaskStatus.COMPLETED || task.isActive) return
            pauseRequested.remove(id)
            cancelRequested.remove(id)
            tasks[id] = task.copy(
                status = DownloadTaskStatus.QUEUED,
                errorMessage = null,
                speedBps = 0L,
                activeThreads = 0,
                updatedAtEpochMs = clockMs()
            )
            changed = true
        }
        if (!changed) return
        publish()
        persistIfDue(force = true)
        scope.launch { schedule() }
    }

    fun retry(id: String) = resume(id)

    fun delete(id: String) {
        var jobToCancel: Job? = null
        var removed = false
        synchronized(stateLock) {
            val task = tasks.remove(id) ?: return
            removed = true
            val job = jobs[id]
            if (job != null) {
                cancelRequested.add(id)
                jobToCancel = job
            }
            if (task.status == DownloadTaskStatus.PAUSED) pauseRequested.remove(id)
        }
        if (!removed) return
        publish()
        persistIfDue(force = true)
        val job = jobToCancel
        if (job != null) {
            job.cancel()
            scope.launch(ioDispatcher) {
                runCatching { job.join() }
                synchronized(stateLock) {
                    if (jobs[id] === job) jobs.remove(id)
                    cancelRequested.remove(id)
                }
                exporter.deleteStaging(id)
                schedule()
            }
        } else {
            scope.launch(ioDispatcher) {
                exporter.deleteStaging(id)
                schedule()
            }
        }
    }

    fun pauseAll() {
        val active = mutableListOf<Pair<String, Job>>()
        var affected = false
        synchronized(stateLock) {
            for (task in tasks.values.toList()) {
                if (task.status == DownloadTaskStatus.QUEUED ||
                    task.status == DownloadTaskStatus.PROBING ||
                    task.status == DownloadTaskStatus.DOWNLOADING ||
                    task.status == DownloadTaskStatus.EXPORTING
                ) {
                    affected = true
                    val job = jobs[task.id]
                    if (job != null) {
                        pauseRequested.add(task.id)
                        active.add(task.id to job)
                    } else {
                        tasks[task.id] = task.copy(
                            status = DownloadTaskStatus.PAUSED,
                            speedBps = 0L,
                            activeThreads = 0,
                            updatedAtEpochMs = clockMs()
                        )
                    }
                }
            }
        }
        if (affected) {
            publish()
            persistIfDue(force = true)
        }
        for ((id, job) in active) {
            job.cancel()
            scope.launch(ioDispatcher) {
                runCatching { job.join() }
                finishPausedJob(id, job)
            }
        }
    }

    fun resumeAll() {
        synchronized(stateLock) {
            for (task in tasks.values.toList()) {
                if (task.status == DownloadTaskStatus.PAUSED) {
                    pauseRequested.remove(task.id)
                    cancelRequested.remove(task.id)
                    tasks[task.id] = task.copy(
                        status = DownloadTaskStatus.QUEUED,
                        errorMessage = null,
                        speedBps = 0L,
                        activeThreads = 0,
                        updatedAtEpochMs = clockMs()
                    )
                }
            }
        }
        publish()
        persistIfDue(force = true)
        scope.launch { schedule() }
    }

    fun cancelAllActive() {
        val active = mutableListOf<Pair<String, Job>>()
        val cleanupIds = mutableListOf<String>()
        synchronized(stateLock) {
            for (task in tasks.values.toList()) {
                if (task.status == DownloadTaskStatus.QUEUED ||
                    task.status == DownloadTaskStatus.PROBING ||
                    task.status == DownloadTaskStatus.DOWNLOADING ||
                    task.status == DownloadTaskStatus.EXPORTING
                ) {
                    val job = jobs[task.id]
                    if (job != null) {
                        cancelRequested.add(task.id)
                        active.add(task.id to job)
                    } else {
                        cleanupIds.add(task.id)
                    }
                    tasks[task.id] = task.copy(
                        status = DownloadTaskStatus.CANCELLED,
                        speedBps = 0L,
                        activeThreads = 0,
                        errorMessage = "已取消",
                        updatedAtEpochMs = clockMs()
                    )
                }
            }
        }
        publish()
        persistIfDue(force = true)
        for (id in cleanupIds) {
            scope.launch(ioDispatcher) {
                exporter.deleteStaging(id)
            }
        }
        for ((id, job) in active) {
            job.cancel()
            scope.launch(ioDispatcher) {
                runCatching { job.join() }
                synchronized(stateLock) {
                    if (jobs[id] === job) jobs.remove(id)
                    cancelRequested.remove(id)
                }
                exporter.deleteStaging(id)
                schedule()
            }
        }
    }

    fun shutdown() {
        unregisterNetworkCallback()
        scope.cancel()
    }

    private suspend fun schedule() = scheduleMutex.withLock {
        val currentSettings = synchronized(stateLock) { settings }
        val wifiOk = !currentSettings.wifiOnly || networkGate.isWifiConnected()
        val toStart = mutableListOf<DownloadTask>()
        var changed = false
        synchronized(stateLock) {
            val activeCount = tasks.values.count { it.isActive }
            var slots = (currentSettings.maxConcurrentTasks - activeCount).coerceAtLeast(0)
            val queued = tasks.values.filter { it.status == DownloadTaskStatus.QUEUED }
                .sortedBy { it.createdAtEpochMs }
            if (!wifiOk) {
                for (task in queued) {
                    if (task.errorMessage != WAITING_WIFI_MESSAGE) {
                        tasks[task.id] = task.copy(
                            errorMessage = WAITING_WIFI_MESSAGE,
                            updatedAtEpochMs = clockMs()
                        )
                        changed = true
                    }
                }
            } else {
                for (task in queued) {
                    if (slots <= 0) break
                    val updated = task.copy(
                        status = DownloadTaskStatus.PROBING,
                        errorMessage = null,
                        speedBps = 0L,
                        activeThreads = 0,
                        updatedAtEpochMs = clockMs()
                    )
                    tasks[task.id] = updated
                    toStart.add(updated)
                    slots--
                    changed = true
                }
            }
        }
        if (changed) {
            publish()
            persistIfDue(force = true)
        }
        for (task in toStart) {
            val job = scope.launch(start = CoroutineStart.LAZY) { runTask(task.id) }
            val registered = synchronized(stateLock) {
                val current = tasks[task.id]
                if (current != null && current.status == DownloadTaskStatus.PROBING) {
                    jobs[task.id] = job
                    true
                } else {
                    false
                }
            }
            if (registered) {
                job.start()
            } else {
                // pause()/pauseAll()/delete() landed between the PROBING transition and
                // job registration; discard the lazy job instead of starting it anyway.
                job.cancel()
            }
        }
    }

    /**
     * Cleans up after a pause()-cancelled job. If cancellation completes before
     * runTask() enters its try/catch (e.g. right after job.start() was dispatched),
     * runTask's CancellationException handler never runs, so fall back atomically
     * to PAUSED here while leaving staging files untouched for a later resume().
     */
    private suspend fun finishPausedJob(id: String, job: Job) {
        var changed = false
        synchronized(stateLock) {
            val wasCurrent = jobs[id] === job
            if (wasCurrent) jobs.remove(id)
            val cancelFlag = cancelRequested.contains(id)
            val task = tasks[id]
            if (task == null || wasCurrent) pauseRequested.remove(id)
            if (wasCurrent && !cancelFlag && task != null && task.isActive) {
                tasks[id] = task.copy(
                    status = DownloadTaskStatus.PAUSED,
                    speedBps = 0L,
                    activeThreads = 0,
                    updatedAtEpochMs = clockMs()
                )
                changed = true
            }
        }
        if (changed) {
            publish()
            persistIfDue(force = true)
        }
        schedule()
    }

    private suspend fun runTask(id: String) {
        val currentJob = currentCoroutineContext()[Job]
        val task = synchronized(stateLock) { tasks[id] } ?: return
        val currentSettings = synchronized(stateLock) { settings }
        val engine = ChunkedDownloadEngine(
            httpClient = okHttpClient,
            allowLocalTestServer = allowLocalTestServer,
            rateLimiter = rateLimiter,
            refreshProvider = linkRefreshProvider,
            diagnosticLog = diagnosticLog
        )
        val request = DownloadRequest(
            taskId = id,
            url = task.url,
            fileName = task.fileName,
            headers = task.headers,
            mirrorUrls = task.mirrorUrls,
            expectedSha256 = task.expectedSha256,
            panId = task.panId,
            sourceRef = task.sourceRef,
            maxThreads = task.threads.coerceIn(1, 64),
            adaptiveConcurrency = currentSettings.adaptiveConcurrency,
            workDir = exporter.stagingDir(),
            serverSpeedCapHint = task.serverSpeedCapHint
        )
        try {
            val result = engine.download(request) { progress ->
                handleProgress(id, progress)
            }
            updateTask(
                id,
                forcePersist = true
            ) { current ->
                current.copy(
                    status = DownloadTaskStatus.EXPORTING,
                    totalBytes = result.totalBytes,
                    downloadedBytes = result.downloadedBytes,
                    supportsRange = result.supportsRange,
                    finalUrl = result.finalUrl,
                    serverSpeedCapHint = result.serverSpeedCapHint ?: current.serverSpeedCapHint,
                    speedBps = 0L,
                    activeThreads = 0,
                    errorMessage = null,
                    updatedAtEpochMs = clockMs()
                )
            }
            val exportName = result.suggestedFileName?.takeIf { it.isNotBlank() } ?: task.fileName
            val exportResult = try {
                exporter.export(id, exportName, task.relativeSubdir)
            } catch (e: IOException) {
                throw DownloadException(
                    DownloadErrorCode.IO,
                    "导出到下载目录失败，请检查存储权限后重试",
                    e
                )
            }
            val now = clockMs()
            updateTask(id, forcePersist = true) { current ->
                current.copy(
                    status = DownloadTaskStatus.COMPLETED,
                    totalBytes = maxOf(result.totalBytes, result.downloadedBytes),
                    downloadedBytes = maxOf(result.totalBytes, result.downloadedBytes),
                    speedBps = 0L,
                    activeThreads = 0,
                    exportedUri = exportResult.uri,
                    savePath = exportResult.displayPath,
                    completedAtEpochMs = now,
                    errorMessage = null,
                    updatedAtEpochMs = now
                )
            }
            diagnosticLog?.record("任务 $id 已导出到 ${exportResult.displayPath}")
        } catch (e: CancellationException) {
            val cancelFlag: Boolean
            val stillExists: Boolean
            val ownsJob: Boolean
            synchronized(stateLock) {
                ownsJob = currentJob != null && jobs[id] === currentJob
                cancelFlag = if (ownsJob) {
                    cancelRequested.remove(id)
                } else {
                    cancelRequested.contains(id)
                }
                if (ownsJob) pauseRequested.remove(id)
                stillExists = tasks.containsKey(id)
            }
            if (!ownsJob) return
            if (cancelFlag || !stillExists) exporter.deleteStaging(id)
            if (stillExists) {
                val nextStatus = if (cancelFlag) DownloadTaskStatus.CANCELLED else DownloadTaskStatus.PAUSED
                updateTask(id, forcePersist = true) { current ->
                    current.copy(
                        status = nextStatus,
                        speedBps = 0L,
                        activeThreads = 0,
                        errorMessage = if (cancelFlag) "已取消" else current.errorMessage,
                        updatedAtEpochMs = clockMs()
                    )
                }
            }
        } catch (e: DownloadException) {
            diagnosticLog?.record("任务 $id 下载失败：${e.code}")
            updateTask(id, forcePersist = true) { current ->
                current.copy(
                    status = DownloadTaskStatus.FAILED,
                    speedBps = 0L,
                    activeThreads = 0,
                    errorMessage = e.message ?: "下载失败，请稍后重试",
                    updatedAtEpochMs = clockMs()
                )
            }
        } catch (e: Exception) {
            diagnosticLog?.record("任务 $id 下载失败：UNKNOWN")
            updateTask(id, forcePersist = true) { current ->
                current.copy(
                    status = DownloadTaskStatus.FAILED,
                    speedBps = 0L,
                    activeThreads = 0,
                    errorMessage = "下载失败，请稍后重试",
                    updatedAtEpochMs = clockMs()
                )
            }
        } finally {
            synchronized(stateLock) {
                if (currentJob != null && jobs[id] === currentJob) {
                    jobs.remove(id)
                    pauseRequested.remove(id)
                    cancelRequested.remove(id)
                }
            }
            persistIfDue(force = true)
            scope.launch { schedule() }
        }
    }

    private fun handleProgress(id: String, progress: EngineProgress) {
        val ignored = synchronized(stateLock) {
            pauseRequested.contains(id) || cancelRequested.contains(id) || !tasks.containsKey(id)
        }
        if (ignored) return
        val now = clockMs()
        val total = if (progress.totalBytes > 0L) progress.totalBytes else 0L
        val remaining = (total - progress.downloadedBytes).coerceAtLeast(0L)
        val eta = if (progress.speedBps > 0L && total > progress.downloadedBytes) {
            remaining / progress.speedBps
        } else {
            null
        }
        updateTask(id) { current ->
            current.copy(
                status = DownloadTaskStatus.DOWNLOADING,
                totalBytes = total,
                downloadedBytes = progress.downloadedBytes.coerceAtLeast(0L),
                speedBps = progress.speedBps.coerceAtLeast(0L),
                etaSeconds = eta,
                threads = progress.targetThreads.coerceAtLeast(1),
                activeThreads = progress.activeThreads.coerceAtLeast(0),
                supportsRange = progress.supportsRange,
                segments = progress.segments,
                throttleCount = progress.throttleCount,
                finalUrl = progress.finalUrl,
                serverSpeedCapHint = progress.serverSpeedCapHint ?: current.serverSpeedCapHint,
                errorMessage = null,
                updatedAtEpochMs = now
            )
        }
    }

    private fun updateTask(
        id: String,
        forcePersist: Boolean = false,
        transform: (DownloadTask) -> DownloadTask
    ): DownloadTask? {
        val updated: DownloadTask? = synchronized(stateLock) {
            val current = tasks[id] ?: return null
            val next = transform(current)
            tasks[id] = next
            next
        }
        if (updated != null) {
            publish()
            persistIfDue(force = forcePersist)
        }
        return updated
    }

    private fun publish() {
        val list: List<DownloadTask>
        val activeCount: Int
        val totalSpeed: Long
        synchronized(stateLock) {
            list = tasks.values.sortedByDescending { it.createdAtEpochMs }
            activeCount = tasks.values.count { it.isActive }
            totalSpeed = tasks.values.filter { it.isActive }.sumOf { it.speedBps }
        }
        _tasks.value = list
        _telemetry.value = DownloadTelemetry(
            totalSpeedBps = totalSpeed,
            activeCount = activeCount,
            tasks = list,
            timestampEpochMs = clockMs()
        )
        if (activeCount > 0) {
            notifier?.onActive(list, totalSpeed, activeCount)
        } else {
            notifier?.onIdle()
        }
    }

    private fun persistIfDue(force: Boolean) {
        val now = clockMs()
        synchronized(stateLock) {
            if (!force && now - lastPersistMs < TASK_PERSIST_INTERVAL_MS) return
            lastPersistMs = now
        }
        scope.launch {
            persistMutex.withLock {
                writeTasksSnapshot(synchronized(stateLock) { tasks.values.toList() })
            }
        }
    }

    private fun writeTasksSnapshot(snapshot: List<DownloadTask>) {
        try {
            val jsonText = json.encodeToString(ListSerializer(DownloadTask.serializer()), snapshot)
            val fileText = if (payloadCipher != null) {
                val envelope = PersistedTaskEnvelope(payload = payloadCipher.encode(jsonText))
                json.encodeToString(PersistedTaskEnvelope.serializer(), envelope)
            } else {
                jsonText
            }
            val parent = taskFile.parentFile
            if (parent != null && !parent.exists()) parent.mkdirs()
            val temp = File(parent, "${taskFile.name}.tmp.${System.nanoTime()}")
            try {
                temp.writeText(fileText, Charsets.UTF_8)
                try {
                    Files.move(
                        temp.toPath(),
                        taskFile.toPath(),
                        StandardCopyOption.REPLACE_EXISTING,
                        StandardCopyOption.ATOMIC_MOVE
                    )
                } catch (_: Exception) {
                    Files.move(temp.toPath(), taskFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
                }
            } finally {
                if (temp.exists()) temp.delete()
            }
        } catch (e: Exception) {
            diagnosticLog?.record("任务队列保存失败")
        }
    }

    private fun loadTasksFromDisk() {
        if (!taskFile.exists()) return
        try {
            val rawText = taskFile.readText(Charsets.UTF_8)
            val listText = if (payloadCipher != null) {
                val envelope = runCatching {
                    json.decodeFromString(PersistedTaskEnvelope.serializer(), rawText)
                }.getOrNull()
                if (envelope != null) {
                    val decoded = payloadCipher.decode(envelope.payload)
                    if (decoded == null) {
                        if (envelope.payload.startsWith("enc:") && envelope.payload.isNotEmpty()) {
                            backupLockedTaskFile(rawText)
                            diagnosticLog?.record("任务队列处于锁定状态，已备份加密任务文件")
                        }
                        return
                    }
                    decoded
                } else {
                    rawText
                }
            } else {
                rawText
            }
            val loaded = json.decodeFromString(ListSerializer(DownloadTask.serializer()), listText)
            synchronized(stateLock) {
                for (task in loaded) {
                    val normalizedStatus = when (task.status) {
                        DownloadTaskStatus.PROBING,
                        DownloadTaskStatus.DOWNLOADING,
                        DownloadTaskStatus.EXPORTING -> DownloadTaskStatus.PAUSED
                        else -> task.status
                    }
                    tasks[task.id] = task.copy(
                        status = normalizedStatus,
                        speedBps = 0L,
                        activeThreads = 0,
                        relativeSubdir = DownloadFileNames.sanitizeRelativeSubdir(task.relativeSubdir),
                        segments = task.segments
                    )
                }
            }
        } catch (e: Exception) {
            diagnosticLog?.record("任务队列读取失败，已忽略损坏数据")
        }
    }

    private fun backupLockedTaskFile(rawText: String) {
        try {
            val parent = taskFile.parentFile
            if (parent != null && !parent.exists()) parent.mkdirs()
            File(parent, "${taskFile.name}.locked.bak").writeText(rawText, Charsets.UTF_8)
        } catch (_: Exception) {
            // Best effort; the original encrypted file remains intact if backup fails.
        }
    }

    private fun applyRateLimit() {
        val effective = synchronized(stateLock) { settings.effectiveSpeedLimitBps() }
        rateLimiter.setRate(effective)
    }

    private fun deriveFileName(url: String): String {
        val withoutQuery = url.substringBefore('?').substringBefore('#')
        val last = withoutQuery.trimEnd('/').substringAfterLast('/', "")
        return last.ifBlank { "download" }
    }

    @SuppressLint("MissingPermission")
    private fun registerNetworkCallback() {
        try {
            connectivityManager?.registerDefaultNetworkCallback(networkCallback)
        } catch (_: Exception) {
            // Network callbacks are best-effort; manual schedule triggers still work.
        }
    }

    private fun unregisterNetworkCallback() {
        try {
            connectivityManager?.unregisterNetworkCallback(networkCallback)
        } catch (_: Exception) {
            // Ignore when callback was never registered.
        }
    }

    private companion object {
        const val WAITING_WIFI_MESSAGE = "等待 Wi-Fi 连接后开始"
        const val TASK_PERSIST_INTERVAL_MS = 1_500L
    }
}
