package com.linkswift.android

import com.linkswift.core.download.EnqueueDownloadRequest
import com.linkswift.core.driver.LanzouDriver
import com.linkswift.core.model.DownloadLinkResult
import com.linkswift.core.model.DownloadTask
import com.linkswift.core.model.PanId

/**
 * App-level Lanzou share-link flow: resolve the public share page through
 * [LanzouDriver.resolveShareLink] and enqueue the resulting direct link with
 * Lanzou's recommended thread count. Split from MainViewModel so the flow is
 * unit-testable with a stub resolver.
 */
class LanzouShareFlow(
    private val resolveLink: suspend (String, String?) -> DownloadLinkResult,
    private val enqueue: (EnqueueDownloadRequest) -> DownloadTask
) {
    constructor(
        driver: LanzouDriver,
        enqueue: (EnqueueDownloadRequest) -> DownloadTask
    ) : this(
        resolveLink = { shareUrl, password -> driver.resolveShareLink(shareUrl, password) },
        enqueue = enqueue
    )

    suspend fun resolveAndEnqueue(shareUrl: String, password: String?): DownloadTask {
        val url = shareUrl.trim()
        require(url.isNotEmpty()) { "请输入蓝奏云分享链接" }
        val code = password?.trim()?.takeIf { it.isNotEmpty() }
        val link = resolveLink(url, code)
        return enqueue(
            EnqueueDownloadRequest(
                url = link.url,
                fileName = link.fileName,
                headers = link.headers,
                mirrorUrls = link.mirrorUrls,
                panId = PanId.LANZOU,
                threads = link.recommendedThreads,
                serverSpeedCapHint = link.serverSpeedCapHint
            )
        )
    }
}
