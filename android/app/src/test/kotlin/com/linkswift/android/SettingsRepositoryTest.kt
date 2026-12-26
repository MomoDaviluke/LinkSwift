package com.linkswift.android

import com.linkswift.core.model.AppSettings
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class SettingsRepositoryTest {
    @get:Rule
    val temp = TemporaryFolder()

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        prettyPrint = true
    }

    @Test
    fun concurrentUpdatesAreAtomicAndPersistLeavesNoTempFiles() = runBlocking {
        val file = File(temp.root, "settings.json")
        val repository = SettingsRepository(file, json)
        val threads = 8
        val perThread = 50
        val pool = Executors.newFixedThreadPool(threads)
        val start = CountDownLatch(1)
        val done = CountDownLatch(threads)
        try {
            repeat(threads) {
                pool.submit {
                    try {
                        start.await()
                        repeat(perThread) {
                            repository.update { current ->
                                current.copy(defaultThreads = (current.defaultThreads % 64) + 1)
                            }
                        }
                    } finally {
                        done.countDown()
                    }
                }
            }
            start.countDown()
            assertTrue("concurrent updates timed out", done.await(15, TimeUnit.SECONDS))

            var expected = AppSettings.default().defaultThreads
            repeat(threads * perThread) { expected = (expected % 64) + 1 }
            assertEquals(expected, repository.settings.value.defaultThreads)

            withTimeout(10_000L) {
                while (true) {
                    val decoded = runCatching {
                        json.decodeFromString(AppSettings.serializer(), file.readText(Charsets.UTF_8))
                    }.getOrNull()
                    if (decoded?.defaultThreads == expected) break
                    delay(20L)
                }
            }
            delay(100L)
            val leftovers = temp.root.listFiles().orEmpty().filter { it.name.contains(".tmp.") }
            assertTrue("persist must clean temporary files: $leftovers", leftovers.isEmpty())
            assertFalse(file.readText(Charsets.UTF_8).isBlank())
        } finally {
            pool.shutdownNow()
            repository.close()
            repository.close()
        }
    }
}
