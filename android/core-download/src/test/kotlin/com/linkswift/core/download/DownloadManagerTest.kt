package com.linkswift.core.download

import com.linkswift.core.model.AppSettings
import com.linkswift.core.model.DownloadTask
import com.linkswift.core.model.DownloadTaskStatus
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlin.coroutines.CoroutineContext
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
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class DownloadManagerTest {
    @get:Rule
    val temp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var exporter: FakeExporter
    private lateinit var diagnosticLog: DiagnosticLog
    private lateinit var manager: DownloadManager
    private val slow = AtomicBoolean(true)
    private val ranges = Collections.synchronizedList(mutableListOf<String>())
    private val sampleData = ByteArray(128 * 1024) { index -> ((index * 29 + 11) and 0xff).toByte() }

    private class FakeExporter(private val root: File) : DownloadExporter {
        val stagingRoot: File = File(root, "staging").apply { mkdirs() }
        val exported: MutableMap<String, ByteArray> = Collections.synchronizedMap(mutableMapOf())
        val exportedSubdirs: MutableMap<String, String?> =
            Collections.synchronizedMap(mutableMapOf())

        @Volatile
        var failExport: Boolean = false

        override fun stagingDir(): File = stagingRoot

        override fun stagingFile(taskId: String): File = File(stagingRoot, "$taskId.part")

        override fun metaFile(taskId: String): File = File(stagingRoot, "$taskId.meta.json")

        override fun deleteStaging(taskId: String) {
            runCatching { stagingFile(taskId).delete() }
            runCatching { metaFile(taskId).delete() }
        }

        override fun export(taskId: String, rawFileName: String): ExportResult {
            if (failExport) throw IOException("simulated export failure")
            val part = stagingFile(taskId)
            if (!part.exists()) throw IOException("staging file missing")
            val bytes = part.readBytes()
            val outDir = File(root, "out").apply { mkdirs() }
            val target = File(outDir, rawFileName)
            target.writeBytes(bytes)
            exported[taskId] = bytes
            deleteStaging(taskId)
            return ExportResult(
                uri = "file://${target.absolutePath}",
                displayPath = target.absolutePath,
                displayName = rawFileName,
                sizeBytes = bytes.size.toLong()
            )
        }

        override fun export(taskId: String, rawFileName: String, relativeSubdir: String?): ExportResult {
            exportedSubdirs[taskId] = relativeSubdir
            return export(taskId, rawFileName)
        }
    }

    /**
     * Deterministic dispatcher for reproducing the narrow pause window between
     * job.start() and the coroutine entering runTask(). Queued blocks only run
     * when the test calls [runNext]/[drain]; [enableBackground] forwards future
     * dispatches to a real dispatcher so resume() can finish the download.
     */
    private class ManualDispatcher : CoroutineDispatcher() {
        private val lock = Any()
        private val queue = ArrayDeque<Runnable>()

        @Volatile
        private var delegate: CoroutineDispatcher? = null

        override fun dispatch(context: CoroutineContext, block: Runnable) {
            val target = delegate
            if (target != null) {
                target.dispatch(context, block)
                return
            }
            synchronized(lock) { queue.addLast(block) }
        }

        fun runNext(): Boolean {
            val next = synchronized(lock) { queue.removeFirstOrNull() } ?: return false
            next.run()
            return true
        }

        fun drain() {
            while (runNext()) {
                // Keep executing queued continuations deterministically on the test thread.
            }
        }

        fun enableBackground(target: CoroutineDispatcher) {
            delegate = target
        }
    }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .build()
        exporter = FakeExporter(temp.newFolder("root"))
        diagnosticLog = DiagnosticLog()
        slow.set(true)
        ranges.clear()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "HEAD") {
                    return MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Length", sampleData.size.toString())
                        .setHeader("Accept-Ranges", "bytes")
                        .setHeader("ETag", "\"manager-etag\"")
                }
                val range = request.getHeader("Range")
                    ?: return MockResponse().setResponseCode(200).setBody(Buffer().write(sampleData))
                val parsed = parseRange(range) ?: return MockResponse().setResponseCode(416)
                if (range != "bytes=0-0") ranges.add(range)
                val slice = sampleData.copyOfRange(parsed.first.toInt(), parsed.second.toInt() + 1)
                val response = MockResponse()
                    .setResponseCode(206)
                    .setHeader("Accept-Ranges", "bytes")
                    .setHeader("Content-Range", "bytes ${parsed.first}-${parsed.second}/${sampleData.size}")
                    .setHeader("Content-Length", slice.size.toString())
                    .setBody(Buffer().write(slice))
                if (slow.get() && slice.size > 1) {
                    response.throttleBody(8L * 1024L, 100L, TimeUnit.MILLISECONDS)
                }
                return response
            }
        }
        manager = createManager()
        manager.start()
    }

    @After
    fun tearDown() {
        runCatching { manager.shutdown() }
        runCatching { server.shutdown() }
        runCatching { client.dispatcher.executorService.shutdown() }
        runCatching { client.connectionPool.evictAll() }
    }

    private fun createManager(
        settings: AppSettings = AppSettings(
            defaultThreads = 2,
            maxConcurrentTasks = 2,
            adaptiveConcurrency = false,
            speedLimitBps = 0L
        )
    ): DownloadManager = DownloadManager(
        taskFile = File(temp.root, "download-tasks.json"),
        exporter = exporter,
        okHttpClient = client,
        rateLimiter = TokenBucketRateLimiter(),
        initialSettings = settings,
        diagnosticLog = diagnosticLog,
        ioDispatcher = Dispatchers.IO
    )

    private fun parseRange(header: String?): Pair<Long, Long>? {
        val match = Regex("bytes=(\\d+)-(\\d+)").find(header ?: return null) ?: return null
        return match.groupValues[1].toLong() to match.groupValues[2].toLong()
    }

    private fun parseMetaSegments(file: File): List<Triple<Long, Long, Long>> {
        val root = Json.parseToJsonElement(file.readText()).jsonObject
        return root["segments"]!!.jsonArray.map { element ->
            val obj = element.jsonObject
            Triple(
                obj["start"]!!.jsonPrimitive.long,
                obj["end"]!!.jsonPrimitive.long,
                obj["downloaded"]!!.jsonPrimitive.long
            )
        }
    }

    private fun sha256(data: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(data)
        return digest.joinToString("") { "%02x".format(it) }
    }

    private suspend fun awaitTaskState(
        id: String,
        timeoutMs: Long = 15_000L,
        predicate: (DownloadTask) -> Boolean
    ): DownloadTask = withTimeout(timeoutMs) {
        manager.tasksFlow.first { list ->
            list.firstOrNull { it.id == id }?.let(predicate) == true
        }.first { it.id == id }
    }

    private suspend fun awaitStagingDeleted(file: File, timeoutMs: Long = 10_000L) {
        withTimeout(timeoutMs) {
            while (file.exists()) delay(20L)
        }
    }

    @Test
    fun pauseAndResumePreserveStagingAndResumeFromExactOffset() = runBlocking {
        val task = manager.enqueue(
            EnqueueDownloadRequest(
                url = server.url("/pause.bin").toString(),
                fileName = "paused.bin",
                threads = 2
            )
        )
        awaitTaskState(task.id) {
            it.status == DownloadTaskStatus.DOWNLOADING && it.downloadedBytes >= 24L * 1024L
        }
        manager.pause(task.id)
        val paused = awaitTaskState(task.id) { it.status == DownloadTaskStatus.PAUSED }
        assertEquals(0L, paused.speedBps)
        val part = exporter.stagingFile(task.id)
        val meta = exporter.metaFile(task.id)
        assertTrue("pause must keep .part", part.exists())
        assertTrue("pause must keep .meta.json", meta.exists())
        assertEquals(sampleData.size.toLong(), part.length())

        val metaSegments = parseMetaSegments(meta)
        val priorDownloaded = metaSegments.sumOf { it.third }
        assertTrue("expected partial progress, got $priorDownloaded", priorDownloaded in 1L until sampleData.size.toLong())

        ranges.clear()
        slow.set(false)
        manager.resume(task.id)
        val completed = awaitTaskState(task.id, 20_000L) { it.status == DownloadTaskStatus.COMPLETED }
        assertEquals(sampleData.size.toLong(), completed.downloadedBytes)
        val exported = exporter.exported[task.id]
        assertNotNull("expected successful export", exported)
        assertTrue(exported!!.contentEquals(sampleData))
        assertEquals(sha256(sampleData), sha256(exported))
        assertFalse(part.exists())
        assertFalse(meta.exists())

        val parsedRanges = ranges.mapNotNull { parseRange(it) }
        for ((start, end, downloaded) in metaSegments) {
            val len = end - start + 1L
            if (downloaded >= len) {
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
    }

    @Test
    fun pauseAllAndResumeAllKeepProgressAndFinishBothTasks() = runBlocking {
        val first = manager.enqueue(
            EnqueueDownloadRequest(url = server.url("/all-1.bin").toString(), fileName = "all-1.bin", threads = 2)
        )
        val second = manager.enqueue(
            EnqueueDownloadRequest(url = server.url("/all-2.bin").toString(), fileName = "all-2.bin", threads = 2)
        )
        awaitTaskState(first.id) {
            it.status == DownloadTaskStatus.DOWNLOADING && it.downloadedBytes >= 8L * 1024L
        }
        awaitTaskState(second.id) {
            it.status == DownloadTaskStatus.DOWNLOADING && it.downloadedBytes >= 8L * 1024L
        }
        manager.pauseAll()
        awaitTaskState(first.id) { it.status == DownloadTaskStatus.PAUSED }
        awaitTaskState(second.id) { it.status == DownloadTaskStatus.PAUSED }
        for (id in listOf(first.id, second.id)) {
            assertTrue(exporter.stagingFile(id).exists())
            assertTrue(exporter.metaFile(id).exists())
        }

        slow.set(false)
        manager.resumeAll()
        val doneFirst = awaitTaskState(first.id, 20_000L) { it.status == DownloadTaskStatus.COMPLETED }
        val doneSecond = awaitTaskState(second.id, 20_000L) { it.status == DownloadTaskStatus.COMPLETED }
        assertTrue(exporter.exported[doneFirst.id]!!.contentEquals(sampleData))
        assertTrue(exporter.exported[doneSecond.id]!!.contentEquals(sampleData))
        assertEquals(sha256(sampleData), sha256(exporter.exported[doneFirst.id]!!))
        assertEquals(sha256(sampleData), sha256(exporter.exported[doneSecond.id]!!))
    }

    @Test
    fun deleteAndCancelAllActiveMarkCancelledAndCleanStagingFiles() = runBlocking {
        val deleted = manager.enqueue(
            EnqueueDownloadRequest(url = server.url("/delete.bin").toString(), fileName = "delete.bin", threads = 2)
        )
        val cancelled = manager.enqueue(
            EnqueueDownloadRequest(url = server.url("/cancel.bin").toString(), fileName = "cancel.bin", threads = 2)
        )
        awaitTaskState(deleted.id) {
            it.status == DownloadTaskStatus.DOWNLOADING && it.downloadedBytes >= 8L * 1024L
        }
        awaitTaskState(cancelled.id) {
            it.status == DownloadTaskStatus.DOWNLOADING && it.downloadedBytes >= 8L * 1024L
        }

        val deletedPart = exporter.stagingFile(deleted.id)
        val deletedMeta = exporter.metaFile(deleted.id)
        manager.delete(deleted.id)
        withTimeout(10_000L) {
            manager.tasksFlow.first { list -> list.none { it.id == deleted.id } }
        }
        awaitStagingDeleted(deletedPart)
        awaitStagingDeleted(deletedMeta)

        val cancelledPart = exporter.stagingFile(cancelled.id)
        val cancelledMeta = exporter.metaFile(cancelled.id)
        manager.cancelAllActive()
        val cancelledTask = awaitTaskState(cancelled.id) { it.status == DownloadTaskStatus.CANCELLED }
        assertEquals("已取消", cancelledTask.errorMessage)
        awaitStagingDeleted(cancelledPart)
        awaitStagingDeleted(cancelledMeta)
        assertFalse(exporter.exported.containsKey(deleted.id))
        assertFalse(exporter.exported.containsKey(cancelled.id))
    }

    @Test
    fun updateDigestMismatchPreventsExport() = runBlocking {
        slow.set(false)
        val task = manager.enqueue(EnqueueDownloadRequest(
            url = server.url("/update.apk").toString(), fileName = "update.apk",
            expectedSha256 = "sha256:" + "0".repeat(64)
        ))
        val failed = awaitTaskState(task.id, 15_000L) { it.status == DownloadTaskStatus.FAILED }
        assertTrue(failed.errorMessage.orEmpty().contains("SHA-256"))
        assertFalse(exporter.exported.containsKey(task.id))
        assertFalse(exporter.stagingFile(task.id).exists())
    }

    @Test
    fun exportFailureRetainsStagingAndRetrySucceeds() = runBlocking {
        slow.set(false)
        exporter.failExport = true
        val task = manager.enqueue(
            EnqueueDownloadRequest(url = server.url("/export.bin").toString(), fileName = "export.bin", threads = 2)
        )
        val failed = awaitTaskState(task.id, 15_000L) { it.status == DownloadTaskStatus.FAILED }
        assertTrue(failed.errorMessage.orEmpty().contains("导出到下载目录失败"))
        val part = exporter.stagingFile(task.id)
        val meta = exporter.metaFile(task.id)
        assertTrue("export failure must keep .part", part.exists())
        assertTrue("export failure must keep .meta.json", meta.exists())
        assertTrue(part.readBytes().contentEquals(sampleData))
        assertFalse(exporter.exported.containsKey(task.id))

        exporter.failExport = false
        manager.retry(task.id)
        val completed = awaitTaskState(task.id, 15_000L) { it.status == DownloadTaskStatus.COMPLETED }
        assertTrue(exporter.exported[completed.id]!!.contentEquals(sampleData))
        assertFalse(part.exists())
        assertFalse(meta.exists())
    }

    @Test
    fun lockedTaskQueueIsBackedUpAndWarnedInsteadOfSilentlyDropped() {
        val taskFile = File(temp.root, "locked-tasks.json")
        val original = """{"version":1,"payload":"enc:locked-ciphertext-payload"}"""
        taskFile.writeText(original, Charsets.UTF_8)
        val log = DiagnosticLog()
        val lockedExporter = FakeExporter(temp.newFolder("locked-export"))
        val lockedCipher = object : DownloadPayloadCipher {
            override fun encode(plaintext: String): String = plaintext
            override fun decode(encoded: String): String? = null
        }
        val lockedManager = DownloadManager(
            taskFile = taskFile,
            exporter = lockedExporter,
            okHttpClient = client,
            rateLimiter = TokenBucketRateLimiter(),
            diagnosticLog = log,
            payloadCipher = lockedCipher
        )
        try {
            val backup = File(temp.root, "locked-tasks.json.locked.bak")
            assertTrue("locked task file must be backed up", backup.exists())
            assertEquals(original, backup.readText(Charsets.UTF_8))
            assertTrue(log.snapshot().any { it.contains("锁定") && it.contains("备份") })
            assertTrue(lockedManager.tasksFlow.value.isEmpty())
        } finally {
            lockedManager.shutdown()
        }
    }

    @Test
    fun relativeSubdirIsSanitizedPersistedAndForwardedToExporter() = runBlocking {
        val taskFile = File(temp.root, "subdir-tasks.json")
        val localExporter = FakeExporter(temp.newFolder("subdir-root"))
        val localManager = DownloadManager(
            taskFile = taskFile,
            exporter = localExporter,
            okHttpClient = client,
            rateLimiter = TokenBucketRateLimiter(),
            initialSettings = AppSettings(
                defaultThreads = 2,
                maxConcurrentTasks = 2,
                adaptiveConcurrency = false,
                speedLimitBps = 0L
            ),
            diagnosticLog = diagnosticLog,
            ioDispatcher = Dispatchers.IO
        )
        try {
            slow.set(false)
            localManager.start()
            val task = localManager.enqueue(
                EnqueueDownloadRequest(
                    url = server.url("/folder/01.mp4").toString(),
                    fileName = "01.mp4",
                    threads = 2,
                    relativeSubdir = "../../Course/Week1"
                )
            )
            assertEquals("Course/Week1", task.relativeSubdir)
            val completed = awaitTaskStateOn(localManager, task.id, 20_000L) {
                it.status == DownloadTaskStatus.COMPLETED
            }
            assertEquals("Course/Week1", completed.relativeSubdir)
            assertEquals("Course/Week1", localExporter.exportedSubdirs[task.id])
            assertEquals("Course/Week1", localExporter.exportedSubdirs[completed.id])
            assertTrue(localExporter.exported[task.id]!!.contentEquals(sampleData))

            withTimeout(5_000L) {
                while (!taskFile.exists() ||
                    !taskFile.readText(Charsets.UTF_8).contains("\"relativeSubdir\"")
                ) {
                    delay(20L)
                }
            }
            val persisted = Json.parseToJsonElement(taskFile.readText(Charsets.UTF_8)).jsonArray
                .first { it.jsonObject["id"]!!.jsonPrimitive.content == task.id }
            assertEquals(
                "Course/Week1",
                persisted.jsonObject["relativeSubdir"]!!.jsonPrimitive.content
            )
        } finally {
            runCatching { localManager.shutdown() }
        }

        val reloadedExporter = FakeExporter(temp.newFolder("subdir-reload"))
        val reloadedManager = DownloadManager(
            taskFile = File(temp.root, "subdir-tasks.json"),
            exporter = reloadedExporter,
            okHttpClient = client,
            rateLimiter = TokenBucketRateLimiter(),
            initialSettings = AppSettings(
                defaultThreads = 2,
                maxConcurrentTasks = 2,
                adaptiveConcurrency = false,
                speedLimitBps = 0L
            ),
            diagnosticLog = diagnosticLog,
            ioDispatcher = Dispatchers.IO
        )
        try {
            val reloaded = reloadedManager.tasksFlow.value.first()
            assertEquals("Course/Week1", reloaded.relativeSubdir)
        } finally {
            runCatching { reloadedManager.shutdown() }
        }
    }

    @Test
    fun unsafeRelativeSubdirBecomesNullWhenAllSegmentsAreTraversal() = runBlocking {
        val task = manager.enqueue(
            EnqueueDownloadRequest(
                url = server.url("/flat.bin").toString(),
                fileName = "flat.bin",
                threads = 2,
                relativeSubdir = "/../.."
            )
        )
        assertEquals(null, task.relativeSubdir)
    }

    @Test
    fun pauseInStartupWindowBeforeRunTaskMarksPausedAndKeepsStagingResumable() = runBlocking {
        val manual = ManualDispatcher()
        val localManager = DownloadManager(
            taskFile = File(temp.root, "manual-tasks.json"),
            exporter = exporter,
            okHttpClient = client,
            rateLimiter = TokenBucketRateLimiter(),
            initialSettings = AppSettings(
                defaultThreads = 2,
                maxConcurrentTasks = 2,
                adaptiveConcurrency = false,
                speedLimitBps = 0L
            ),
            diagnosticLog = diagnosticLog,
            ioDispatcher = manual
        )
        try {
            localManager.start()
            manual.drain()

            val task = localManager.enqueue(
                EnqueueDownloadRequest(
                    url = server.url("/startup-window.bin").toString(),
                    fileName = "startup-window.bin",
                    threads = 2
                )
            )
            // enqueue() queues the settings persist and then the scheduling coroutine.
            assertTrue("expected queued persist", manual.runNext())
            assertTrue("expected queued schedule", manual.runNext())
            // schedule() moved the task to PROBING and queued the lazy job's start,
            // but runTask() has not been entered yet.
            val probing = localManager.tasksFlow.value.first { it.id == task.id }
            assertEquals(DownloadTaskStatus.PROBING, probing.status)

            // Simulate staging retained from an earlier partial attempt.
            val part = exporter.stagingFile(task.id)
            val meta = exporter.metaFile(task.id)
            part.writeText("partial-part", Charsets.UTF_8)
            meta.writeText("partial-meta", Charsets.UTF_8)

            localManager.pause(task.id)
            manual.drain()

            val paused = localManager.tasksFlow.value.first { it.id == task.id }
            assertEquals(DownloadTaskStatus.PAUSED, paused.status)
            assertEquals(0L, paused.speedBps)
            assertEquals(0, paused.activeThreads)
            assertEquals(0, localManager.telemetry.value.activeCount)
            assertTrue("pause must keep .part", part.exists())
            assertTrue("pause must keep .meta.json", meta.exists())
            assertEquals("partial-part", part.readText(Charsets.UTF_8))
            assertEquals("partial-meta", meta.readText(Charsets.UTF_8))

            val persistedTasks = Json.parseToJsonElement(
                File(temp.root, "manual-tasks.json").readText(Charsets.UTF_8)
            ).jsonArray
            val persisted = persistedTasks.first {
                it.jsonObject["id"]!!.jsonPrimitive.content == task.id
            }
            assertEquals("PAUSED", persisted.jsonObject["status"]!!.jsonPrimitive.content)

            manual.enableBackground(Dispatchers.IO)
            slow.set(false)
            localManager.resume(task.id)
            val completed = withTimeout(20_000L) {
                localManager.tasksFlow.first { list ->
                    list.firstOrNull { it.id == task.id }?.status == DownloadTaskStatus.COMPLETED
                }.first { it.id == task.id }
            }
            assertEquals(sampleData.size.toLong(), completed.downloadedBytes)
            val exported = exporter.exported[task.id]
            assertNotNull("expected successful export", exported)
            assertTrue(exported!!.contentEquals(sampleData))
            assertEquals(sha256(sampleData), sha256(exported))
            assertFalse(part.exists())
            assertFalse(meta.exists())
        } finally {
            runCatching { localManager.shutdown() }
        }
    }

    @Test
    fun pauseResumeRaceKeepsNewJobMappedSoSecondPauseCancelsIt() = runBlocking {
        val localExporter = FakeExporter(temp.newFolder("race-root"))
        val raceTaskId = AtomicReference<String?>(null)
        val managerRef = AtomicReference<DownloadManager?>(null)
        val resumeTriggered = AtomicBoolean(false)
        val job2Downloading = AtomicBoolean(false)
        val notifier = object : DownloadNotifier {
            override fun onActive(
                tasks: List<DownloadTask>,
                totalSpeedBps: Long,
                activeCount: Int
            ) = Unit

            override fun onIdle() {
                val activeManager = managerRef.get() ?: return
                val id = raceTaskId.get() ?: return
                if (!resumeTriggered.compareAndSet(false, true)) return
                val status = activeManager.tasksFlow.value.firstOrNull { it.id == id }?.status
                if (status != DownloadTaskStatus.PAUSED) return
                // Job1 is inside its CancellationException catch/publish on this thread.
                // Resume synchronously queues job2 and block until job2 is downloading,
                // guaranteeing job1's finally runs while job2 owns jobs[id].
                activeManager.resume(id)
                val deadline = System.nanoTime() + 5_000_000_000L
                while (System.nanoTime() < deadline) {
                    val current = activeManager.tasksFlow.value.firstOrNull { it.id == id }
                    if (current?.status == DownloadTaskStatus.DOWNLOADING) break
                    Thread.sleep(5L)
                }
                job2Downloading.set(true)
            }
        }
        val localManager = DownloadManager(
            taskFile = File(temp.root, "race-tasks.json"),
            exporter = localExporter,
            okHttpClient = client,
            rateLimiter = TokenBucketRateLimiter(),
            initialSettings = AppSettings(
                defaultThreads = 2,
                maxConcurrentTasks = 2,
                adaptiveConcurrency = false,
                speedLimitBps = 0L
            ),
            diagnosticLog = diagnosticLog,
            notifier = notifier,
            ioDispatcher = Dispatchers.IO
        )
        try {
            managerRef.set(localManager)
            localManager.start()
            val task = localManager.enqueue(
                EnqueueDownloadRequest(
                    url = server.url("/race.bin").toString(),
                    fileName = "race.bin",
                    threads = 2
                )
            )
            raceTaskId.set(task.id)
            withTimeout(15_000L) {
                localManager.tasksFlow.first { list ->
                    list.firstOrNull { it.id == task.id }?.let {
                        it.status == DownloadTaskStatus.DOWNLOADING && it.downloadedBytes >= 9L * 1024L
                    } == true
                }
            }

            localManager.pause(task.id)
            withTimeout(15_000L) {
                while (!job2Downloading.get()) delay(10L)
            }
            delay(200L)
            val beforeSecondPause = localManager.tasksFlow.value.first { it.id == task.id }
            assertEquals(DownloadTaskStatus.DOWNLOADING, beforeSecondPause.status)

            localManager.pause(task.id)
            val paused = awaitTaskStateOn(localManager, task.id) {
                it.status == DownloadTaskStatus.PAUSED
            }
            assertEquals(DownloadTaskStatus.PAUSED, paused.status)
            delay(400L)
            val settled = localManager.tasksFlow.value.first { it.id == task.id }
            assertEquals(DownloadTaskStatus.PAUSED, settled.status)
            assertEquals(0L, settled.speedBps)
            assertEquals(0, settled.activeThreads)
            assertTrue("second pause must keep staging", localExporter.stagingFile(task.id).exists())
            assertFalse(localExporter.exported.containsKey(task.id))
        } finally {
            runCatching { localManager.shutdown() }
        }
    }

    private suspend fun awaitTaskStateOn(
        target: DownloadManager,
        id: String,
        timeoutMs: Long = 15_000L,
        predicate: (DownloadTask) -> Boolean
    ): DownloadTask = withTimeout(timeoutMs) {
        target.tasksFlow.first { list ->
            list.firstOrNull { it.id == id }?.let(predicate) == true
        }.first { it.id == id }
    }
}
