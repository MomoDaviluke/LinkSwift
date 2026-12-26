package com.linkswift.core.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareLinkParserTest {
    @Test
    fun parsesBaiduShareTextWithExtractCodeAndNormalizesUrl() {
        val text = "通过网盘分享的文件：报告.pdf 链接: https://pan.baidu.com/s/1AbCdEf?pwd=abcd 提取码: abcd 复制这段内容打开百度网盘"
        val result = ShareLinkParser.parse(text)
        val pan = result.primaryPan
        assertNotNull(pan)
        assertEquals(PanId.BAIDU, pan!!.panId)
        assertEquals("https://pan.baidu.com/s/1AbCdEf", pan.url)
        assertEquals("abcd", pan.extractCode)
    }

    @Test
    fun extractsCodeFromQueryAndFromCodeWord() {
        val quark = ShareLinkParser.parse("我用夸克网盘分享了「资料」链接：https://pan.quark.cn/s/abc12345?pwd=wxyZ")
        assertEquals("wxyZ", quark.primaryPan?.extractCode)
        assertEquals("https://pan.quark.cn/s/abc12345", quark.primaryPan?.url)

        val baidu = ShareLinkParser.parse("链接：https://pan.baidu.com/s/1xyz 码：9a8B")
        assertEquals("9a8B", baidu.primaryPan?.extractCode)
    }

    @Test
    fun recognizesAllSupportedPanShareDomains() {
        val cases = mapOf(
            "https://pan.baidu.com/s/1abc" to PanId.BAIDU,
            "https://pan.quark.cn/s/qwer" to PanId.QUARK,
            "https://drive.uc.cn/s/uc123" to PanId.UC,
            "https://www.alipan.com/s/ali123" to PanId.ALIYUN,
            "https://www.aliyundrive.com/s/ali456" to PanId.ALIYUN,
            "https://www.123pan.com/s/123abc" to PanId.PAN123,
            "https://cloud.189.cn/t/tcloud1" to PanId.TCLOUD,
            "https://cloud.189.cn/web/share?code=tc2" to PanId.TCLOUD,
            "https://caiyun.139.com/m/i?mcloud1" to PanId.MCLOUD,
            "https://pan.xunlei.com/s/xl123" to PanId.XUNLEI,
            "https://www.guangyapan.com/s/gy123" to PanId.GUANGYA,
            "https://abc.lanzoux.com/iLanzou1" to PanId.LANZOU
        )
        for ((url, panId) in cases) {
            val parsed = ShareLinkParser.parse("分享链接 $url 提取码：ab12")
            assertEquals("url=$url", panId, parsed.primaryPan?.panId)
            assertEquals("ab12", parsed.primaryPan?.extractCode)
            assertNull("$url 不应被识别为直链", parsed.primaryDirect)
        }
    }

    @Test
    fun trimsChineseAndAsciiPunctuation() {
        val result = ShareLinkParser.parse("链接（https://pan.quark.cn/s/abc999），提取码：ab12。")
        assertEquals("https://pan.quark.cn/s/abc999", result.primaryPan?.url)
        assertEquals("ab12", result.primaryPan?.extractCode)

        val direct = ShareLinkParser.parse("下载：https://cdn.example.com/files/report.pdf;")
        assertEquals("https://cdn.example.com/files/report.pdf", direct.primaryDirect?.url)
        assertEquals("report.pdf", direct.primaryDirect?.fileName)
    }

    @Test
    fun parsesDirectLinkAndDecodesFileName() {
        val result = ShareLinkParser.parse("https://cdn.example.com/dl/My%20File%20%E6%8A%A5%E5%91%8A.zip?token=secret123")
        val direct = result.primaryDirect
        assertNotNull(direct)
        assertEquals("https://cdn.example.com/dl/My%20File%20%E6%8A%A5%E5%91%8A.zip?token=secret123", direct!!.url)
        assertEquals("My File 报告.zip", direct.fileName)
    }

    @Test
    fun supportsBarePanUrlWithoutScheme() {
        val result = ShareLinkParser.parse("pan.baidu.com/s/1BareLink?pwd=ab12 请查收")
        assertEquals(PanId.BAIDU, result.primaryPan?.panId)
        assertEquals("https://pan.baidu.com/s/1BareLink", result.primaryPan?.url)
        assertEquals("ab12", result.primaryPan?.extractCode)
    }

    @Test
    fun ignoresForbiddenSchemesAndPlainText() {
        assertTrue(ShareLinkParser.parse("javascript:alert(1) https://pan.baidu.com/s/1abc").isEmpty)
        assertTrue(ShareLinkParser.parse("今天天气不错，没有链接").isEmpty)
        assertTrue(ShareLinkParser.parse("").isEmpty)
        assertNull(ShareLinkParser.parse("https://pan.baidu.com/disk/main").primary)
    }

    @Test
    fun parsesMultipleLinksAndKeepsOrder() {
        val result = ShareLinkParser.parse(
            "直链 https://cdn.example.com/a.bin 以及 https://pan.quark.cn/s/multi1 提取码：zz99"
        )
        assertEquals(2, result.links.size)
        assertTrue(result.links[0] is ParsedLink.Direct)
        assertTrue(result.links[1] is ParsedLink.PanShare)
        assertEquals("zz99", (result.links[1] as ParsedLink.PanShare).extractCode)
    }

    @Test
    fun normalizeShareUrlStripsPasscodeAndUsesHttps() {
        assertEquals(
            "https://pan.baidu.com/s/1abc?from=wx",
            ShareLinkParser.normalizeShareUrl("http://pan.baidu.com/s/1abc?pwd=abcd&from=wx&utm_source=x#frag")
        )
        assertEquals(
            "https://cloud.189.cn/web/share?code=keepme",
            ShareLinkParser.normalizeShareUrl("http://cloud.189.cn/web/share?code=keepme&passcode=abcd")
        )
    }
}
