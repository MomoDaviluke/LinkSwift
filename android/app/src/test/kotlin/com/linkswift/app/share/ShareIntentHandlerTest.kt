package com.linkswift.app.share

import com.linkswift.core.model.PanId
import com.linkswift.core.model.ParsedLink
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareIntentHandlerTest {
    @Test
    fun extractsQuarkAndBaiduShareLinksWithExtractionCodes() {
        val quarkText = "看看这个夸克分享 https://pan.quark.cn/s/abc123 提取码 6x7y"
        val quark = ShareIntentExtractor.extractFromText(
            action = ShareIntentExtractor.ACTION_SEND,
            mimeType = "text/plain",
            text = quarkText
        )
        val quarkResult = requireNotNull(quark)
        assertEquals(ShareSource.SYSTEM_SHARE, quarkResult.source)
        assertTrue(quarkResult.hasRecognizedLink)
        val quarkPrimary = requireNotNull(quarkResult.primary as? ParsedLink.PanShare)
        assertEquals(PanId.QUARK, quarkPrimary.panId)
        assertEquals("https://pan.quark.cn/s/abc123", quarkPrimary.url)
        assertEquals("6x7y", quarkPrimary.extractCode)
        assertTrue(quarkResult.rawText.contains("提取码 6x7y"))

        val baiduText = "链接: https://pan.baidu.com/s/1AbCdEf 提取码: 1234"
        val baidu = ShareIntentExtractor.extractFromText(
            action = ShareIntentExtractor.ACTION_SEND,
            mimeType = "text/plain",
            text = baiduText
        )
        val baiduResult = requireNotNull(baidu)
        val baiduPrimary = requireNotNull(baiduResult.primary as? ParsedLink.PanShare)
        assertEquals(PanId.BAIDU, baiduPrimary.panId)
        assertEquals("https://pan.baidu.com/s/1AbCdEf", baiduPrimary.url)
        assertEquals("1234", baiduPrimary.extractCode)
        assertEquals(PanId.BAIDU, baiduResult.primaryPanShare?.panId)
        assertNull(baiduResult.primaryDirect)
    }

    @Test
    fun extractsDirectLinksFileNameAndEnqueuePayload() {
        val directText = "下载地址 https://cdn.example.com/files/report%202024.pdf?token=abc"
        val extracted = ShareIntentExtractor.extractFromText(
            action = ShareIntentExtractor.ACTION_SEND,
            mimeType = "text/plain",
            text = directText
        )
        val directResult = requireNotNull(extracted)
        val direct = requireNotNull(directResult.primary as? ParsedLink.Direct)
        assertEquals("https://cdn.example.com/files/report%202024.pdf?token=abc", direct.url)
        assertEquals("report 2024.pdf", ShareIntentExtractor.suggestedDirectFileName(direct))
        assertTrue(directResult.primaryDirect != null)

        val withQueryName = ShareIntentExtractor.extractFromClipboard(
            "https://cdn.example.com/download?id=1&filename=%E6%8A%A5%E5%91%8A.zip"
        )
        val queryDirect = requireNotNull(withQueryName?.primary as? ParsedLink.Direct)
        assertEquals("报告.zip", ShareIntentExtractor.suggestedDirectFileName(queryDirect))

        assertEquals(
            "Movie.mp4",
            ShareIntentExtractor.defaultFileName("https://cdn.example.com/files/Movie.mp4?x=1")
        )
        assertEquals("报告.zip", ShareIntentExtractor.defaultFileName("https://cdn.example.com/download?filename=%E6%8A%A5%E5%91%8A.zip"))
        assertEquals("download", ShareIntentExtractor.defaultFileName("https://cdn.example.com/"))
        assertEquals("download", ShareIntentExtractor.defaultFileName(null))
    }

    @Test
    fun extractsActionViewDataAndCombinesSubjectFallback() {
        val viewed = ShareIntentExtractor.extractFromText(
            action = ShareIntentExtractor.ACTION_VIEW,
            mimeType = null,
            text = null,
            subject = null,
            dataString = "https://pan.quark.cn/s/view123"
        )
        val viewedResult = requireNotNull(viewed)
        assertEquals(ShareSource.VIEW_LINK, viewedResult.source)
        val viewedPrimary = requireNotNull(viewedResult.primary as? ParsedLink.PanShare)
        assertEquals(PanId.QUARK, viewedPrimary.panId)
        assertEquals("https://pan.quark.cn/s/view123", viewedPrimary.url)

        val withSubject = ShareIntentExtractor.extractFromText(
            action = ShareIntentExtractor.ACTION_SEND,
            mimeType = "text/plain",
            text = "快看这个",
            subject = "https://pan.baidu.com/s/1subject"
        )
        val subjectResult = requireNotNull(withSubject)
        assertEquals("https://pan.baidu.com/s/1subject", (subjectResult.primary as? ParsedLink.PanShare)?.url)
        assertEquals("https://pan.baidu.com/s/1subject", subjectResult.subject)

        val twoLinks = ShareIntentExtractor.parseText(
            "https://cdn.example.com/a.bin\nhttps://cdn.example.com/b.bin",
            ShareSource.CLIPBOARD
        )
        val twoLinkResult = requireNotNull(twoLinks)
        assertEquals(2, twoLinkResult.links.size)
        assertTrue(twoLinkResult.hasMultipleLinks)
        assertEquals(ShareSource.CLIPBOARD, twoLinkResult.source)
        assertEquals("剪贴板", twoLinkResult.sourceLabel)
    }

    @Test
    fun rejectsBlankUnsupportedAndLinklessPayloads() {
        assertNull(ShareIntentExtractor.extractFromText(action = ShareIntentExtractor.ACTION_SEND, text = "   "))
        assertNull(ShareIntentExtractor.extractFromText(action = "android.intent.action.MAIN", text = "https://pan.quark.cn/s/x"))
        assertNull(ShareIntentExtractor.parseText(null))
        assertNull(ShareIntentExtractor.parseText("  \n  "))
        assertNull(ShareIntentExtractor.extractFromClipboard(""))
        assertNull(ShareIntentExtractor.extractFromClipboard("x".repeat(ShareIntentExtractor.MAX_SHARE_TEXT_LENGTH + 1)))

        val linkless = ShareIntentExtractor.parseText("今天天气不错，没有链接", ShareSource.UNKNOWN)
        val linklessResult = requireNotNull(linkless)
        assertFalse(linklessResult.hasRecognizedLink)
        assertNull(linklessResult.primary)
        assertTrue(linklessResult.links.isEmpty())
    }

    @Test
    fun clipboardWatcherAcceptsOnceAndDeduplicatesSameTextOrLink() {
        val watcher = ClipboardLinkWatcher()
        val firstText = "快存 https://pan.quark.cn/s/abc123 提取码 6x7y"
        val first = watcher.onClipboardText(firstText)
        assertTrue(first.shouldNotify)
        assertEquals(ClipboardObservationReason.ACCEPTED, first.reason)
        assertNotNull(first.extracted)
        assertEquals(1, first.linkKeys.size)
        assertTrue(watcher.seenKeyCount() > 0)

        val sameText = watcher.onClipboardText(firstText)
        assertFalse(sameText.shouldNotify)
        assertEquals(ClipboardObservationReason.DUPLICATE, sameText.reason)

        val wrappedSameLink = watcher.onClipboardText("换个文案分享 https://pan.quark.cn/s/abc123 提取码 6x7y 快来")
        assertFalse(wrappedSameLink.shouldNotify)
        assertEquals(ClipboardObservationReason.DUPLICATE, wrappedSameLink.reason)

        val different = watcher.onClipboardText("https://cdn.example.com/files/other.zip")
        assertTrue(different.shouldNotify)
        assertEquals(ClipboardObservationReason.ACCEPTED, different.reason)
    }

    @Test
    fun clipboardWatcherRejectsEmptyTooLongAndLinklessText() {
        val watcher = ClipboardLinkWatcher(maxTextLength = 120)
        assertEquals(ClipboardObservationReason.EMPTY, watcher.onClipboardText(null).reason)
        assertEquals(ClipboardObservationReason.EMPTY, watcher.onClipboardText("  \n ").reason)
        val tooLong = watcher.onClipboardText("x".repeat(200))
        assertFalse(tooLong.shouldNotify)
        assertEquals(ClipboardObservationReason.TOO_LONG, tooLong.reason)

        val noLink = watcher.onClipboardText("只是普通聊天文本")
        assertFalse(noLink.shouldNotify)
        assertEquals(ClipboardObservationReason.NO_LINK, noLink.reason)
        assertEquals(0, watcher.seenKeyCount())
    }

    @Test
    fun clipboardWatcherSupportsIgnoreHandledCurrentAndReset() {
        val watcher = ClipboardLinkWatcher()
        val text = "https://pan.quark.cn/s/abc123 提取码 6x7y"
        val accepted = watcher.onClipboardText(text)
        assertTrue(accepted.shouldNotify)
        assertTrue(watcher.ignoreCurrent())
        assertEquals(ClipboardObservationReason.IGNORED, watcher.onClipboardText(text).reason)
        assertEquals(
            ClipboardObservationReason.IGNORED,
            watcher.onClipboardText("另一段 https://pan.quark.cn/s/abc123 提取码 6x7y").reason
        )
        assertTrue(watcher.isIgnored(text))
        assertFalse(watcher.isIgnored("https://cdn.example.com/other.zip"))

        val fresh = ClipboardLinkWatcher()
        val baiduText = "https://pan.baidu.com/s/1AbCdEf 提取码 1234"
        assertTrue(fresh.markHandled(baiduText))
        val ignored = fresh.onClipboardText(baiduText)
        assertFalse(ignored.shouldNotify)
        assertEquals(ClipboardObservationReason.IGNORED, ignored.reason)
        assertTrue(fresh.ignoredKeyCount() > 0)
        assertTrue(fresh.ignore(null).not())
        assertFalse(fresh.ignoreCurrent())

        fresh.reset()
        assertEquals(0, fresh.ignoredKeyCount())
        assertEquals(0, fresh.seenKeyCount())
        val afterReset = fresh.onClipboardText(baiduText)
        assertTrue(afterReset.shouldNotify)
        assertEquals(ClipboardObservationReason.ACCEPTED, afterReset.reason)
    }

    @Test
    fun clipboardWatcherBoundsRememberedKeys() {
        val watcher = ClipboardLinkWatcher(maxRememberedKeys = 2)
        val first = "https://cdn.example.com/first.bin"
        val second = "https://cdn.example.com/second.bin"
        assertTrue(watcher.onClipboardText(first).shouldNotify)
        assertTrue(watcher.onClipboardText(second).shouldNotify)
        assertTrue(watcher.seenKeyCount() <= 2)
        // The oldest text/link keys were evicted, so the first link may prompt again.
        assertTrue(watcher.onClipboardText(first).shouldNotify)
        assertTrue(watcher.seenKeyCount() <= 2)
    }
}
