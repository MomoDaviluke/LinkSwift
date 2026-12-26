package com.linkswift.android

import com.linkswift.core.download.EnqueueDownloadRequest
import com.linkswift.core.model.DownloadLinkResult
import com.linkswift.core.model.DownloadTask
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.PanId
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LanzouShareFlowTest {
    @Test
    fun resolveAndEnqueueBuildsLanzouMultiThreadRequest() = runBlocking {
        var resolvedUrl: String? = null
        var resolvedPassword: String? = null
        var captured: EnqueueDownloadRequest? = null
        val link = DownloadLinkResult(
            url = "https://cdn.lanzou.example/files/demo.zip",
            mirrorUrls = listOf("https://mirror.lanzou.example/files/demo.zip"),
            headers = mapOf(
                "Referer" to "https://abc.lanzoux.com/iDemo123",
                "User-Agent" to "test-ua"
            ),
            fileName = "演示资料.zip",
            sizeBytes = 4096L,
            recommendedThreads = 16,
            serverSpeedCapHint = "hint-value"
        )
        val flow = LanzouShareFlow(
            resolveLink = { url, password ->
                resolvedUrl = url
                resolvedPassword = password
                link
            },
            enqueue = { request ->
                captured = request
                DownloadTask(
                    id = "lanzou-task-1",
                    url = request.url,
                    fileName = request.fileName,
                    panId = request.panId
                )
            }
        )
        val task = flow.resolveAndEnqueue("  https://abc.lanzoux.com/iDemo123  ", "  ab12  ")
        assertEquals("https://abc.lanzoux.com/iDemo123", resolvedUrl)
        assertEquals("ab12", resolvedPassword)
        val request = requireNotNull(captured)
        assertEquals(link.url, request.url)
        assertEquals(link.fileName, request.fileName)
        assertEquals(link.headers, request.headers)
        assertEquals(link.mirrorUrls, request.mirrorUrls)
        assertEquals(PanId.LANZOU, request.panId)
        assertEquals(16, request.threads)
        assertEquals("hint-value", request.serverSpeedCapHint)
        assertNull(request.sourceRef)
        assertEquals("lanzou-task-1", task.id)
    }

    @Test
    fun blankPasswordIsNormalizedToNull() = runBlocking {
        var seenPassword: String? = "unset"
        val flow = LanzouShareFlow(
            resolveLink = { _, password ->
                seenPassword = password
                DownloadLinkResult(url = "https://cdn.example.com/f.zip", fileName = "f.zip")
            },
            enqueue = { request -> DownloadTask(id = "t1", url = request.url, fileName = request.fileName) }
        )
        flow.resolveAndEnqueue("https://abc.lanzoux.com/iDemo", "   ")
        assertNull(seenPassword)
    }

    @Test
    fun blankUrlAndResolverErrorsPropagateWithoutEnqueue() = runBlocking {
        var resolverCalls = 0
        var enqueueCalls = 0
        val flow = LanzouShareFlow(
            resolveLink = { _, _ ->
                resolverCalls++
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "请输入提取码后重试")
            },
            enqueue = { request ->
                enqueueCalls++
                DownloadTask(id = "never", url = request.url, fileName = request.fileName)
            }
        )
        val blankError = runCatching { flow.resolveAndEnqueue("   ", null) }.exceptionOrNull()
        assertTrue(blankError is IllegalArgumentException)
        assertEquals("请输入蓝奏云分享链接", blankError?.message)
        assertEquals(0, resolverCalls)

        val resolveError = runCatching {
            flow.resolveAndEnqueue("https://abc.lanzoux.com/iDemo", null)
        }.exceptionOrNull()
        assertTrue(resolveError is DriverError)
        assertEquals("请输入提取码后重试", resolveError?.message)
        assertEquals(1, resolverCalls)
        assertEquals(0, enqueueCalls)
    }
}
