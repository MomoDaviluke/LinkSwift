package com.linkswift.core.driver

import com.linkswift.core.model.AuthKind
import com.linkswift.core.model.Breadcrumb
import com.linkswift.core.model.DownloadLinkResult
import com.linkswift.core.model.DriveCapabilities
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriveListPage
import com.linkswift.core.model.DriverAuthStatus
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.PanDriver
import com.linkswift.core.model.PanId
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Base64
import java.util.Locale
import java.util.concurrent.TimeUnit

class MCloudDriverOptions(
    val getCookieHeader: suspend (String) -> String,
    val hasAuthCookies: (suspend () -> Boolean)? = null,
    val clearAuthCookies: (suspend () -> Unit)? = null,
    val httpClient: OkHttpClient = OkHttpClient(),
    val apiBaseUrl: String = DEFAULT_API_BASE,
    val now: () -> Long = System::currentTimeMillis,
    val signKeyProvider: () -> String = { generateMcloudKey() },
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedDownloadHostSuffixes: List<String> = DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES
) {
    companion object {
        const val DEFAULT_API_BASE = "https://personal-kd-njs.yun.139.com"
        const val MCLOUD_ORIGIN = "https://yun.139.com/"
        const val LIST_PATH = "/hcy/file/list"
        const val DOWNLOAD_PATH = "/hcy/file/getDownloadUrl"
        val DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES = listOf(
            ".139.com",
            ".mcloud.139.com",
            ".cmcc.cn",
            ".chinamobile.com",
            ".aliyuncs.com"
        )
    }
}

class MCloudDriver(private val options: MCloudDriverOptions) : PanDriver {
    override val id: String = "mcloud"
    override val panId: PanId = PanId.MCLOUD
    override val displayName: String = "移动云盘"
    override val capabilities: DriveCapabilities = DriveCapabilities(
        browse = true,
        search = false,
        directDownload = true,
        shareResolve = false,
        authKind = AuthKind.COOKIE
    )

    private val client: OkHttpClient = options.httpClient.newBuilder()
        .apply { if (options.timeoutMs > 0L) callTimeout(options.timeoutMs, TimeUnit.MILLISECONDS) }
        .build()

    override suspend fun checkAuth(): DriverAuthStatus {
        var authenticated = false
        try {
            val hasCookies = options.hasAuthCookies
            if (hasCookies != null && !hasCookies.invoke()) {
                authenticated = false
            } else {
                val cookieHeader = options.getCookieHeader(MCloudDriverOptions.MCLOUD_ORIGIN)
                val token = extractCookieValue(cookieHeader, "authorization")
                authenticated = token != null &&
                    token.length <= MAX_AUTH_LENGTH &&
                    !UrlGuard.CONTROL_CHARS.containsMatchIn(token)
            }
        } catch (_: Exception) {
            authenticated = false
        }
        return DriverAuthStatus(
            authenticated = authenticated,
            detail = if (authenticated) "已登录移动云盘" else "移动云盘未登录，请先登录"
        )
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val dirIdValue = dirId?.trim()?.takeIf { it.isNotEmpty() } ?: "/"
        if (!isValidDirId(dirIdValue)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "移动云盘目录标识不合法", retryable = false)
        }
        val payload = buildJsonObject {
            put("parentFileId", dirIdValue)
            put(
                "pageInfo",
                buildJsonObject {
                    put("pageSize", DEFAULT_PAGE_SIZE)
                    put("pageCursor", cursor?.trim().orEmpty())
                }
            )
            put("orderBy", "name")
            put("orderDirection", "ASC")
            put("imageThumbnailStyleList", JsonArray(emptyList()))
        }
        val record = fetchSignedPost(MCloudDriverOptions.LIST_PATH, payload)
        val data = record["data"].asObjectOrNull() ?: JsonObject(emptyMap())
        val rawItems = data["items"].asArrayOrNull() ?: JsonArray(emptyList())
        val basePath = basePathFor(dirIdValue)

        val entries = mutableListOf<DriveEntry>()
        for (raw in rawItems) {
            val item = raw.asObjectOrNull() ?: continue
            val rawId = firstNonNullElement(item, listOf("fileId", "contentId", "contentID"))
            val fileId = strictStringOf(rawId)?.trim().orEmpty()
            val rawName = firstNonNullElement(item, listOf("name", "contentName"))
            val name = strictStringOf(rawName).orEmpty()
            if (fileId.isEmpty() || name.isEmpty()) continue
            val isDir = strictStringOf(item["type"]) == "folder"
            val rawSize = firstNonNullElement(item, listOf("size", "contentSize"))
            val rawParentId = strictStringOf(item["parentFileId"])
            entries.add(
                DriveEntry(
                    id = fileId,
                    name = name,
                    path = if (basePath == "/") "/$name" else "$basePath/$name",
                    isDir = isDir,
                    sizeBytes = if (isDir) 0L else parseStrictNonNegativeNumber(rawSize),
                    updatedAtEpochMs = parseMcloudTimestamp(
                        firstNonNullElement(item, listOf("updatedAt", "updateTime", "lastUpdateTime"))
                    ),
                    parentId = rawParentId ?: dirIdValue,
                    panId = PanId.MCLOUD,
                    driverId = id
                )
            )
        }
        entries.sortWith(compareBy<DriveEntry> { !it.isDir })

        val nextCursor = strictStringOf(data["nextPageCursor"])?.trim().orEmpty()
        val hasMore = nextCursor.isNotEmpty()
        val breadcrumbs = mutableListOf(Breadcrumb("全部文件", "/", "/"))
        if (dirIdValue != "/") {
            val label = if (basePath != "/") {
                basePath.split('/').filter { it.isNotEmpty() }.lastOrNull() ?: "当前目录"
            } else {
                "当前目录"
            }
            breadcrumbs.add(Breadcrumb(label, basePath, dirIdValue))
        }
        return DriveListPage(
            driverId = id,
            path = basePath,
            dirId = dirIdValue,
            breadcrumbs = breadcrumbs,
            entries = entries,
            hasMore = hasMore,
            nextCursor = if (hasMore) nextCursor else null
        )
    }

    override suspend fun resolveDownload(entry: DriveEntry): DownloadLinkResult {
        if (entry.isDir) {
            throw DriverError(
                DriverErrorCode.UNSUPPORTED,
                "不支持直接下载文件夹，请进入文件夹选择文件",
                retryable = false
            )
        }
        if (!isValidFileId(entry.id)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "移动云盘文件标识不合法", retryable = false)
        }
        val record = fetchSignedPost(
            MCloudDriverOptions.DOWNLOAD_PATH,
            buildJsonObject { put("fileId", entry.id) }
        )
        val data = record["data"].asObjectOrNull()
        val rawUrl = strictStringOf(data?.get("url"))?.trim()?.takeIf { it.isNotEmpty() }
            ?: strictStringOf(data?.get("cdnUrl"))?.trim()?.takeIf { it.isNotEmpty() }
            ?: ""
        if (rawUrl.isEmpty()) {
            throw DriverError(
                DriverErrorCode.NOT_FOUND,
                "未找到可下载的移动云盘文件直链",
                retryable = false
            )
        }
        val validated = try {
            UrlGuard.validateDownloadUrl(
                rawUrl = rawUrl,
                panLabel = displayName,
                allowedHostSuffixes = options.allowedDownloadHostSuffixes,
                allowCleartextTestHosts = options.allowCleartextTestHosts
            )
        } catch (e: DriverError) {
            throw DriverError(
                DriverErrorCode.UNKNOWN,
                e.message,
                retryable = false
            )
        }
        return DownloadLinkResult(
            url = validated.url,
            fileName = entry.name.trim().ifEmpty { "download" },
            sizeBytes = entry.sizeBytes.takeIf { it > 0L },
            // Never forward Authorization or Cookie headers to CDN download URLs.
            headers = emptyMap(),
            recommendedThreads = PanId.MCLOUD.defaultThreads
        )
    }

    suspend fun logout(): Boolean {
        val clear = options.clearAuthCookies ?: return false
        clear.invoke()
        return true
    }

    private suspend fun resolveAuthorizationHeader(): String {
        val hasCookies = options.hasAuthCookies
        if (hasCookies != null) {
            val present = try {
                hasCookies.invoke()
            } catch (_: Exception) {
                false
            }
            if (!present) {
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "移动云盘未登录，请先登录", retryable = false)
            }
        }
        val cookieHeader = try {
            options.getCookieHeader(MCloudDriverOptions.MCLOUD_ORIGIN)
        } catch (_: Exception) {
            ""
        }
        val token = extractCookieValue(cookieHeader, "authorization")
        if (token == null || token.length > MAX_AUTH_LENGTH || UrlGuard.CONTROL_CHARS.containsMatchIn(token)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "移动云盘未登录，请先登录", retryable = false)
        }
        return token
    }

    private suspend fun fetchSignedPost(path: String, payload: JsonObject): JsonObject {
        val authToken = resolveAuthorizationHeader()
        val bodyJson = payload.toString()
        val key = options.signKeyProvider()
        val sign = computeMcloudSign(bodyJson, options.now(), key)
        val rawBase = options.apiBaseUrl.trimEnd('/') + path
        if (rawBase.toHttpUrlOrNull() == null) {
            throw DriverError(DriverErrorCode.UNKNOWN, "移动云盘服务地址无效", retryable = false)
        }
        val headers = linkedMapOf(
            "Authorization" to authToken,
            "Mcloud-Sign" to sign.headerValue,
            "Caller" to "web",
            "CMS-DEVICE" to "default",
            "Mcloud-Channel" to "1000101",
            "Mcloud-Client" to "10701",
            "Mcloud-Version" to "7.14.0",
            "Content-Type" to "application/json;charset=UTF-8",
            "Accept" to "application/json, text/plain, */*"
        )
        val raw = fetchRawJson(rawBase, "POST", headers, bodyJson)
        if (raw.status == 401 || codeEquals(raw.body, 401L)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "移动云盘登录已过期，请重新登录", retryable = false)
        }
        if (raw.status == 403) {
            throw DriverError(DriverErrorCode.UNKNOWN, "无权限访问该移动云盘资源", retryable = false)
        }
        if (raw.status == 429) {
            throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
        }
        if (raw.status == 404) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到目标移动云盘文件或目录", retryable = false)
        }
        if (!raw.ok) {
            throw DriverError(DriverErrorCode.UNKNOWN, "移动云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        val body = raw.body
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "移动云盘返回数据异常", retryable = true)
        if (isStrictFalse(body["success"])) {
            throw DriverError(DriverErrorCode.UNKNOWN, "移动云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        return body
    }

    private suspend fun fetchRawJson(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String?
    ): RawResponse {
        val builder = try {
            Request.Builder().url(url)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "移动云盘服务地址无效", retryable = false)
        }
        headers.forEach { (key, value) -> builder.header(key, value) }
        val request = if (method.equals("POST", ignoreCase = true)) {
            builder.post((body ?: "").toByteArray(Charsets.UTF_8).toRequestBody(JSON_MEDIA)).build()
        } else {
            builder.get().build()
        }
        val response = try {
            client.newCall(request).awaitDriverResponse()
        } catch (e: CancellationException) {
            throw e
        } catch (e: IOException) {
            throw driverNetworkError(displayName, e)
        }
        var status = 0
        var ok = false
        var text = ""
        response.use { resp ->
            status = resp.code
            ok = resp.isSuccessful
            text = try {
                resp.readBodyText()
            } catch (e: IOException) {
                throw DriverError(
                    DriverErrorCode.NETWORK,
                    "移动云盘网络请求失败，请稍后重试",
                    retryable = true,
                    cause = e
                )
            }
        }
        val trimmed = text.trim()
        var parsedBody: JsonObject? = null
        if (trimmed.isEmpty()) {
            if (ok) {
                throw DriverError(DriverErrorCode.UNKNOWN, "移动云盘返回数据异常", retryable = true)
            }
        } else {
            val parsed = try {
                DriverJson.parseToJsonElement(trimmed)
            } catch (_: Exception) {
                if (ok) {
                    throw DriverError(DriverErrorCode.UNKNOWN, "移动云盘返回数据异常", retryable = true)
                }
                null
            }
            parsedBody = parsed.asObjectOrNull()
        }
        return RawResponse(status, ok, parsedBody)
    }

    private fun extractCookieValue(cookieHeader: String, targetName: String): String? {
        if (cookieHeader.isEmpty()) return null
        val targetLower = targetName.lowercase(Locale.ROOT)
        for (part in cookieHeader.split(';')) {
            val eqIndex = part.indexOf('=')
            if (eqIndex <= 0) continue
            val name = part.substring(0, eqIndex).trim().lowercase(Locale.ROOT)
            if (name == targetLower) {
                val value = part.substring(eqIndex + 1).trim()
                return value.takeIf { it.isNotEmpty() }
            }
        }
        return null
    }

    private fun isValidDirId(dirId: String): Boolean {
        if (dirId == "/") return true
        if (dirId.isEmpty() || dirId.length > MAX_ID_LENGTH) return false
        if (UrlGuard.CONTROL_CHARS.containsMatchIn(dirId) || dirId.contains('\\')) return false
        return dirId.split('/').none { it == ".." }
    }

    private fun isValidFileId(fileId: String): Boolean {
        if (fileId.isEmpty() || fileId.length > MAX_ID_LENGTH) return false
        if (UrlGuard.CONTROL_CHARS.containsMatchIn(fileId) || fileId.contains('\\') || fileId.contains('/')) {
            return false
        }
        return fileId != "." && fileId != ".."
    }

    private fun basePathFor(dirId: String): String {
        if (dirId == "/") return "/"
        val segments = dirId.split('/').filter { it.isNotEmpty() }
        return if (segments.isEmpty()) "/" else "/" + segments.joinToString("/")
    }

    private fun computeMcloudSign(bodyJson: String, nowMs: Long, key: String): McloudSign {
        val time = formatUtc8Timestamp(nowMs)
        val serialized = bodyJson.replace(Regex("\\s"), "")
        val encoded = encodeUriComponentJs(serialized)
        val sorted = encoded.toCharArray().sorted().joinToString("")
        val bodyDigest = md5Hex(Base64.getEncoder().encodeToString(sorted.toByteArray(Charsets.UTF_8)))
        val metaDigest = md5Hex("$time:$key")
        val sign = md5Hex(bodyDigest + metaDigest).uppercase(Locale.ROOT)
        return McloudSign(time, key, sign, "$time,$key,$sign")
    }

    private fun formatUtc8Timestamp(nowMs: Long): String =
        Instant.ofEpochMilli(nowMs)
            .atOffset(ZoneOffset.ofHours(8))
            .format(UTC8_FORMATTER)

    private fun encodeUriComponentJs(input: String): String {
        val out = StringBuilder(input.length * 2)
        var index = 0
        while (index < input.length) {
            val codePoint = input.codePointAt(index)
            if (codePoint < 128 && URI_COMPONENT_UNRESERVED[codePoint]) {
                out.append(codePoint.toChar())
            } else {
                val bytes = String(Character.toChars(codePoint)).toByteArray(Charsets.UTF_8)
                for (byte in bytes) {
                    val value = byte.toInt() and 0xff
                    out.append('%')
                    out.append(HEX_UPPER[value ushr 4])
                    out.append(HEX_UPPER[value and 0x0f])
                }
            }
            index += Character.charCount(codePoint)
        }
        return out.toString()
    }

    private fun md5Hex(input: String): String {
        val digest = MessageDigest.getInstance("MD5").digest(input.toByteArray(Charsets.UTF_8))
        return buildString(digest.size * 2) {
            for (byte in digest) {
                val value = byte.toInt() and 0xff
                append(HEX_LOWER[value ushr 4])
                append(HEX_LOWER[value and 0x0f])
            }
        }
    }

    private fun parseMcloudTimestamp(element: JsonElement?): Long {
        if (element == null || element is JsonNull) return 0L
        val primitive = element as? JsonPrimitive ?: return 0L
        if (!primitive.isString) {
            val number = primitive.doubleOrNull ?: return 0L
            if (!number.isFinite() || number <= 0.0) return 0L
            return if (number < 1_000_000_000_000.0) (number * 1000.0).toLong() else number.toLong()
        }
        val trimmed = primitive.content.trim()
        if (trimmed.isEmpty()) return 0L
        return parseDateMillis(trimmed) ?: 0L
    }

    private fun parseDateMillis(input: String): Long? {
        val trimmed = input.trim()
        if (trimmed.isEmpty()) return null
        if (Regex("^\\d+$").matches(trimmed)) {
            val digits = trimmed.toLongOrNull() ?: return null
            if (digits <= 0L) return null
            return if (digits < 1_000_000_000_000L) digits * 1000L else digits
        }
        val normalized = trimmed.replaceFirst(" ", "T")
        val candidates = listOf(
            runCatching { Instant.parse(normalized).toEpochMilli() },
            runCatching { OffsetDateTime.parse(normalized, DateTimeFormatter.ISO_OFFSET_DATE_TIME).toInstant().toEpochMilli() },
            runCatching {
                LocalDateTime.parse(normalized, DateTimeFormatter.ISO_LOCAL_DATE_TIME)
                    .toInstant(ZoneOffset.ofHours(8)).toEpochMilli()
            },
            runCatching {
                LocalDate.parse(normalized, DateTimeFormatter.ISO_LOCAL_DATE)
                    .atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
            }
        )
        return candidates.firstOrNull { it.isSuccess && (it.getOrNull() ?: 0L) > 0L }?.getOrNull()
    }

    private fun parseStrictNonNegativeNumber(element: JsonElement?): Long {
        if (element == null || element is JsonNull) return 0L
        val primitive = element as? JsonPrimitive ?: return 0L
        if (primitive.isString) return 0L
        val number = primitive.doubleOrNull ?: return 0L
        if (!number.isFinite() || number < 0.0) return 0L
        return number.toLong()
    }

    private fun codeEquals(body: JsonObject?, expected: Long): Boolean {
        val primitive = body?.get("code") as? JsonPrimitive ?: return false
        if (primitive is JsonNull) return false
        if (primitive.isString) return primitive.content == expected.toString()
        val number = primitive.doubleOrNull ?: return false
        return number == expected.toDouble()
    }

    private fun isStrictFalse(element: JsonElement?): Boolean {
        val primitive = element as? JsonPrimitive ?: return false
        if (primitive is JsonNull || primitive.isString) return false
        return primitive.booleanOrNull == false
    }

    private fun firstNonNullElement(obj: JsonObject?, keys: List<String>): JsonElement? {
        if (obj == null) return null
        for (key in keys) {
            val element = obj[key] ?: continue
            if (element is JsonNull) continue
            return element
        }
        return null
    }

    private fun strictStringOf(element: JsonElement?): String? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is JsonNull || !primitive.isString) return null
        return primitive.content
    }

    private data class RawResponse(val status: Int, val ok: Boolean, val body: JsonObject?)

    private data class McloudSign(val time: String, val key: String, val sign: String, val headerValue: String)

    private companion object {
        const val DEFAULT_PAGE_SIZE = 100
        const val MAX_PAGE_SIZE = 200
        const val MAX_ID_LENGTH = 256
        const val MAX_AUTH_LENGTH = 4096
        const val HEX_LOWER = "0123456789abcdef"
        const val HEX_UPPER = "0123456789ABCDEF"
        const val KEY_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
        val JSON_MEDIA = "application/json;charset=UTF-8".toMediaType()
        val UTC8_FORMATTER: DateTimeFormatter =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss", Locale.US)
        val URI_COMPONENT_UNRESERVED: BooleanArray = BooleanArray(128).apply {
            for (c in 'A'..'Z') this[c.code] = true
            for (c in 'a'..'z') this[c.code] = true
            for (c in '0'..'9') this[c.code] = true
            for (c in "-_.!~*'()") this[c.code] = true
        }
    }
}

private fun generateMcloudKey(): String {
    val random = SecureRandom()
    val bytes = ByteArray(16)
    random.nextBytes(bytes)
    val alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    return buildString(bytes.size) {
        for (byte in bytes) append(alphabet[(byte.toInt() and 0xff) % alphabet.length])
    }
}
