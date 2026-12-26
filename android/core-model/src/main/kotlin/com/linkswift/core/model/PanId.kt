package com.linkswift.core.model

/**
 * Every storage backend LinkSwift can talk to. All ten cloud pans now have
 * native drivers; `phase1` is kept only for backwards-compatible callers.
 */
enum class PanId(
    val displayName: String,
    val shortName: String,
    val defaultThreads: Int,
    val maxThreads: Int,
    val homeUrl: String? = null,
    val domains: List<String> = emptyList(),
    val cookieDomains: List<String> = emptyList(),
    val authCookieNames: List<String> = emptyList(),
    val requiredAuthCookieNames: List<String> = emptyList(),
    val accentColor: String? = null,
    val phase1: Boolean = false
) {
    BAIDU(
        displayName = "百度网盘",
        shortName = "百度",
        defaultThreads = 16,
        maxThreads = 64,
        homeUrl = "https://pan.baidu.com/",
        domains = listOf("pan.baidu.com", "yun.baidu.com"),
        cookieDomains = listOf("baidu.com"),
        authCookieNames = listOf("BDUSS", "STOKEN"),
        requiredAuthCookieNames = listOf("BDUSS", "STOKEN"),
        accentColor = "#2932E1",
        phase1 = true
    ),
    QUARK(
        displayName = "夸克网盘",
        shortName = "夸克",
        defaultThreads = 24,
        maxThreads = 64,
        homeUrl = "https://pan.quark.cn/",
        domains = listOf("pan.quark.cn"),
        cookieDomains = listOf("quark.cn"),
        authCookieNames = listOf("__pus", "__puus"),
        requiredAuthCookieNames = listOf("__puus"),
        accentColor = "#5B5BFF",
        phase1 = true
    ),
    UC(
        displayName = "UC 网盘",
        shortName = "UC",
        defaultThreads = 48,
        maxThreads = 64,
        homeUrl = "https://drive.uc.cn/",
        domains = listOf("drive.uc.cn"),
        cookieDomains = listOf("uc.cn"),
        authCookieNames = listOf("__pus", "__puus"),
        requiredAuthCookieNames = listOf("__puus"),
        accentColor = "#FF6A00",
        phase1 = true
    ),
    ALIYUN(
        displayName = "阿里云盘",
        shortName = "阿里",
        defaultThreads = 16,
        maxThreads = 64,
        homeUrl = "https://www.alipan.com/drive/file/backup",
        domains = listOf("www.alipan.com", "www.aliyundrive.com", "alipan.com", "aliyundrive.com"),
        cookieDomains = listOf("alipan.com", "aliyundrive.com"),
        authCookieNames = listOf("ctoken", "token"),
        accentColor = "#6366F1",
        phase1 = true
    ),
    PAN123(
        displayName = "123 云盘",
        shortName = "123",
        defaultThreads = 16,
        maxThreads = 64,
        homeUrl = "https://www.123pan.com/",
        domains = listOf("123pan.com", "123pan.cn", "123684.com", "123865.com", "123952.com", "123912.com"),
        cookieDomains = listOf("123pan.com", "123pan.cn", "123684.com", "123865.com", "123952.com", "123912.com"),
        authCookieNames = listOf("authorToken", "token"),
        accentColor = "#1677FF",
        phase1 = true
    ),
    TCLOUD(
        displayName = "天翼云盘",
        shortName = "天翼",
        defaultThreads = 16,
        maxThreads = 64,
        homeUrl = "https://cloud.189.cn/web/main/",
        domains = listOf("cloud.189.cn"),
        cookieDomains = listOf("189.cn"),
        authCookieNames = listOf("COOKIE_LOGIN_USER", "SSON"),
        accentColor = "#0B6EFD",
        phase1 = true
    ),
    MCLOUD(
        displayName = "移动云盘",
        shortName = "移动",
        defaultThreads = 16,
        maxThreads = 64,
        homeUrl = "https://yun.139.com/",
        domains = listOf("yun.139.com", "caiyun.139.com"),
        cookieDomains = listOf("139.com"),
        authCookieNames = listOf("ORCHES-C-TOKEN", "ORCHES-C-ACCOUNT", "authorization"),
        requiredAuthCookieNames = listOf("authorization"),
        accentColor = "#0085D0",
        phase1 = true
    ),
    XUNLEI(
        displayName = "迅雷云盘",
        shortName = "迅雷",
        defaultThreads = 16,
        maxThreads = 64,
        homeUrl = "https://pan.xunlei.com/",
        domains = listOf("pan.xunlei.com"),
        cookieDomains = listOf("xunlei.com"),
        authCookieNames = listOf("sessionid", "userid"),
        accentColor = "#007AFF",
        phase1 = true
    ),
    GUANGYA(
        displayName = "光鸭云盘",
        shortName = "光鸭",
        defaultThreads = 16,
        maxThreads = 64,
        homeUrl = "https://www.guangyapan.com/",
        domains = listOf("www.guangyapan.com", "guangyapan.com"),
        cookieDomains = listOf("guangyapan.com"),
        authCookieNames = listOf("token", "session"),
        accentColor = "#F59E0B",
        phase1 = true
    ),
    LANZOU(
        displayName = "蓝奏云",
        shortName = "蓝奏",
        defaultThreads = 8,
        maxThreads = 64,
        homeUrl = "https://pc.woozooo.com/account.php?action=login",
        domains = listOf("woozooo.com", "lanzou.com", "lanzou.cn", "lanzn.com", "lanzv.com"),
        cookieDomains = listOf("woozooo.com"),
        authCookieNames = listOf("phpdisk_info"),
        accentColor = "#0EA5E9",
        phase1 = true
    ),
    WEBDAV(
        displayName = "WebDAV",
        shortName = "WebDAV",
        defaultThreads = 8,
        maxThreads = 64,
        accentColor = "#0F766E",
        phase1 = true
    ),
    DIRECT(
        displayName = "HTTP(S) 直链",
        shortName = "直链",
        defaultThreads = 8,
        maxThreads = 64,
        accentColor = "#059669",
        phase1 = true
    );

    val isCloudPan: Boolean get() = this != WEBDAV && this != DIRECT

    companion object {
        val phase2CloudPans: List<PanId>
            get() = entries.filter { it.isCloudPan && !it.phase1 }
    }
}

data class PanAccelerationPolicy(
    val panId: PanId,
    val threads: Int,
    val userAgent: String? = null,
    val referer: String? = null,
    val acceptLanguage: String? = null,
    val extraHeaders: Map<String, String> = emptyMap()
)

object PanAccelerationPolicies {
    const val QUARK_DOWNLOAD_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
            "Chrome/130.0.0.0 Safari/537.36 QuarkPC/6.9.7.761 QuarkCloudDrivePC/6.9.7.761 quark-cloud-drive/2.5.40"
    const val UC_DOWNLOAD_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
            "uc-cloud-drive/1.8.8 Chrome/100.0.4896.160 Electron/18.3.5.16-b62cf9c50d Safari/537.36 Channel/ucpan_other_ch"
    const val GUANGYA_DOWNLOAD_UA =
        "Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/34.0.1847.131 Safari/537.36"
    const val BAIDU_DOWNLOAD_UA = "pan.baidu.com"
    const val MAX_DOWNLOAD_THREADS = 64

    private val policies: Map<PanId, PanAccelerationPolicy> = mapOf(
        PanId.BAIDU to PanAccelerationPolicy(PanId.BAIDU, PanId.BAIDU.defaultThreads, userAgent = BAIDU_DOWNLOAD_UA),
        PanId.QUARK to PanAccelerationPolicy(PanId.QUARK, PanId.QUARK.defaultThreads, userAgent = QUARK_DOWNLOAD_UA, referer = "https://pan.quark.cn/"),
        PanId.UC to PanAccelerationPolicy(
            PanId.UC,
            PanId.UC.defaultThreads,
            userAgent = UC_DOWNLOAD_UA,
            extraHeaders = mapOf("Sec-Ch-Ua" to "\"Not=A?Brand\";v=\"99\", \"Chromium\";v=\"100\", \"Google Chrome\";v=\"100\"")
        ),
        PanId.ALIYUN to PanAccelerationPolicy(PanId.ALIYUN, PanId.ALIYUN.defaultThreads, referer = "https://www.alipan.com/"),
        PanId.PAN123 to PanAccelerationPolicy(PanId.PAN123, PanId.PAN123.defaultThreads),
        PanId.TCLOUD to PanAccelerationPolicy(PanId.TCLOUD, PanId.TCLOUD.defaultThreads),
        PanId.MCLOUD to PanAccelerationPolicy(PanId.MCLOUD, PanId.MCLOUD.defaultThreads),
        PanId.XUNLEI to PanAccelerationPolicy(PanId.XUNLEI, PanId.XUNLEI.defaultThreads),
        PanId.GUANGYA to PanAccelerationPolicy(PanId.GUANGYA, PanId.GUANGYA.defaultThreads, userAgent = GUANGYA_DOWNLOAD_UA),
        PanId.LANZOU to PanAccelerationPolicy(PanId.LANZOU, PanId.LANZOU.defaultThreads, acceptLanguage = "zh-CN,zh;q=0.9"),
        PanId.WEBDAV to PanAccelerationPolicy(PanId.WEBDAV, PanId.WEBDAV.defaultThreads),
        PanId.DIRECT to PanAccelerationPolicy(PanId.DIRECT, PanId.DIRECT.defaultThreads)
    )

    fun policy(panId: PanId?): PanAccelerationPolicy? = panId?.let { policies[it] }

    /** Fill only missing/blank header values; explicit caller-provided values always win. */
    fun applyHeaderDefaults(headers: Map<String, String>, panId: PanId?): Map<String, String> {
        val policy = policy(panId) ?: return headers
        val out = LinkedHashMap(headers)
        val fields = buildList {
            policy.userAgent?.let { add("User-Agent" to it) }
            policy.referer?.let { add("Referer" to it) }
            policy.acceptLanguage?.let { add("Accept-Language" to it) }
            addAll(policy.extraHeaders.entries.map { it.key to it.value })
        }
        for ((name, value) in fields) {
            val existingKey = out.keys.firstOrNull { it.equals(name, ignoreCase = true) }
            if (existingKey != null) {
                if (out[existingKey].isNullOrBlank()) out[existingKey] = value
            } else {
                out[name] = value
            }
        }
        return out
    }

    fun targetThreads(panId: PanId?, fallbackDefaultThreads: Int, requestedThreads: Int? = null): Int {
        val cap = panId?.maxThreads ?: MAX_DOWNLOAD_THREADS
        val policyThreads = panId?.defaultThreads ?: 1
        val fallback = fallbackDefaultThreads.coerceIn(1, MAX_DOWNLOAD_THREADS)
        val target = maxOf(fallback, policyThreads).coerceAtMost(cap)
        return (requestedThreads ?: target).coerceIn(1, cap)
    }
}
