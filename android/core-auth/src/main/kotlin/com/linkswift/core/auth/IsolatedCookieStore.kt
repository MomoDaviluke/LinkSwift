package com.linkswift.core.auth

import com.linkswift.core.model.PanId
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.io.File

@Serializable
data class StoredCookie(
    val panId: PanId,
    val name: String,
    val value: String,
    val domain: String,
    val path: String = "/",
    val expiresAtEpochMs: Long? = null,
    val secure: Boolean = true,
    val httpOnly: Boolean = false,
    val hostOnly: Boolean = false,
    val createdAtEpochMs: Long = 0L
)

@Serializable
private data class CookiePersistPayload(
    val version: Int = 1,
    val cookies: List<StoredCookie> = emptyList()
)

@Serializable
private data class CookieEnvelopeV1(
    val version: Int = 1,
    val payload: String
)

@Serializable
private data class CookieEnvelopeV2(
    val version: Int = 2,
    val partitions: Map<String, String> = emptyMap()
)

/**
 * Per-pan Cookie partitions encrypted independently (v2 envelope). A partition
 * that cannot be decrypted remains untouched in `lockedPartitions` and is merged
 * back verbatim when other pans write, so a temporarily unavailable Keystore can
 * never erase an existing pan's cookies. Legacy v1 single-payload files are
 * migrated on successful decode; undecodable v1 files are copied to a `.locked.bak`
 * snapshot before any new write.
 */
class IsolatedCookieStore(
    private val file: File,
    private val codec: SecretCodec,
    private val clock: () -> Long = System::currentTimeMillis
) {
    private val lock = Any()
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val cookies: MutableList<StoredCookie> = mutableListOf()
    private val lockedPartitions: MutableMap<PanId, String> = linkedMapOf()
    private var needsMigration = false

    init {
        loadFromDisk()
        if (needsMigration) {
            runCatching { synchronized(lock) { persistLocked() } }
        }
    }

    /**
     * Imports a raw `Cookie` header captured by the one-shot login WebView into
     * the selected pan partition. Domain without a leading dot is treated as a
     * pan-level domain cookie so subdomains of the same pan can use it; partitions
     * of other pans remain completely untouched.
     */
    fun importRawCookieHeader(panId: PanId, domain: String, rawCookieHeader: String): Int {
        return synchronized(lock) {
        val normalizedDomain = normalizeDomain(domain) ?: return 0
        if (rawCookieHeader.isBlank()) return 0
        val now = clock()
        var imported = 0
        for (part in rawCookieHeader.split(';')) {
            val pair = part.trim()
            if (pair.isEmpty() || pair.startsWith("$")) continue
            val eq = pair.indexOf('=')
            if (eq <= 0) continue
            val name = pair.substring(0, eq).trim()
            val value = pair.substring(eq + 1).trim()
            if (!isValidCookieName(name) || containsControlChars(value)) continue
            cookies.removeAll {
                it.panId == panId && it.name == name && it.domain.equals(normalizedDomain, ignoreCase = true) && it.path == "/"
            }
            cookies.add(
                StoredCookie(
                    panId = panId,
                    name = name,
                    value = value,
                    domain = normalizedDomain,
                    path = "/",
                    expiresAtEpochMs = null,
                    secure = true,
                    httpOnly = false,
                    hostOnly = false,
                    createdAtEpochMs = now
                )
            )
            imported++
        }
        if (imported > 0) {
            lockedPartitions.remove(panId)
            persistLocked()
        }
        imported
        }
    }

    fun saveCookies(panId: PanId, incoming: List<StoredCookie>): Int {
        return synchronized(lock) {
        if (incoming.isEmpty()) return 0
        val now = clock()
        var saved = 0
        for (raw in incoming) {
            val domain = normalizeDomain(raw.domain) ?: continue
            if (!isValidCookieName(raw.name) || containsControlChars(raw.value)) continue
            val cookie = raw.copy(
                panId = panId,
                domain = domain,
                path = raw.path.ifBlank { "/" },
                createdAtEpochMs = if (raw.createdAtEpochMs > 0) raw.createdAtEpochMs else now
            )
            cookies.removeAll {
                it.panId == panId && it.name == cookie.name &&
                    it.domain.equals(cookie.domain, ignoreCase = true) && it.path == cookie.path
            }
            if (cookie.expiresAtEpochMs == null || cookie.expiresAtEpochMs > now) {
                cookies.add(cookie)
            }
            saved++
        }
        if (saved > 0) {
            lockedPartitions.remove(panId)
            persistLocked()
        }
        saved
        }
    }

    fun allCookies(panId: PanId, includeExpired: Boolean = false): List<StoredCookie> = synchronized(lock) {
        val now = clock()
        cookies.filter {
            it.panId == panId && (includeExpired || it.expiresAtEpochMs == null || it.expiresAtEpochMs > now)
        }
    }

    fun cookiesFor(panId: PanId, url: HttpUrl, now: Long = clock()): List<StoredCookie> = synchronized(lock) {
        cookies.asSequence()
            .filter { it.panId == panId }
            .filter { it.expiresAtEpochMs == null || it.expiresAtEpochMs > now }
            .filter { !it.secure || url.isHttps }
            .filter { matchesDomain(url.host, it.domain, it.hostOnly) }
            .filter { matchesPath(url.encodedPath, it.path) }
            .sortedByDescending { it.path.length }
            .toList()
    }

    fun cookieHeaderFor(panId: PanId, url: HttpUrl, now: Long = clock()): String {
        val seen = mutableSetOf<String>()
        val pairs = mutableListOf<String>()
        for (cookie in cookiesFor(panId, url, now)) {
            if (cookie.name.isEmpty() || !seen.add(cookie.name)) continue
            pairs.add("${cookie.name}=${cookie.value}")
        }
        return pairs.joinToString("; ")
    }

    fun cookieHeaderFor(panId: PanId, url: String, now: Long = clock()): String {
        val parsed = url.toHttpUrlOrNull() ?: return ""
        return cookieHeaderFor(panId, parsed, now)
    }

    /** True when any required auth cookie for this pan exists with a non-blank value. */
    fun hasAuthCookies(panId: PanId, url: HttpUrl? = null, now: Long = clock()): Boolean {
        val requiredNames = panId.requiredAuthCookieNames.ifEmpty { panId.authCookieNames }.toSet()
        if (requiredNames.isEmpty()) return false
        val candidates = if (url != null) cookiesFor(panId, url, now) else allCookies(panId)
        return candidates.any { cookie ->
            cookie.value.isNotBlank() && requiredNames.any { it.equals(cookie.name, ignoreCase = true) }
        }
    }

    fun hasAuthCookies(panId: PanId, url: String): Boolean {
        val parsed = url.toHttpUrlOrNull() ?: return false
        return hasAuthCookies(panId, parsed)
    }

    fun clearPan(panId: PanId): Boolean = synchronized(lock) {
        val removedCookies = cookies.removeAll { it.panId == panId }
        val removedLocked = lockedPartitions.remove(panId) != null
        val changed = removedCookies || removedLocked
        if (changed) persistLocked()
        changed
    }

    fun clearAll(): Boolean = synchronized(lock) {
        val changed = cookies.isNotEmpty() || lockedPartitions.isNotEmpty()
        cookies.clear()
        lockedPartitions.clear()
        if (changed) persistLocked()
        changed
    }

    private fun loadFromDisk() {
        val text = AtomicFiles.readText(file) ?: return
        try {
            val root = json.parseToJsonElement(text) as? JsonObject
            val version = (root?.get("version") as? JsonPrimitive)?.intOrNull ?: 1
            if (version >= 2) {
                val envelope = json.decodeFromString(CookieEnvelopeV2.serializer(), text)
                for ((panName, encoded) in envelope.partitions) {
                    if (encoded.isBlank()) continue
                    val panId = PanId.entries.firstOrNull { it.name == panName } ?: continue
                    val payloadText = codec.decode(encoded)
                    if (payloadText == null) {
                        // Preserve the original ciphertext so writes to other pans merge it back.
                        lockedPartitions[panId] = encoded
                        continue
                    }
                    val payload = try {
                        json.decodeFromString(CookiePersistPayload.serializer(), payloadText)
                    } catch (_: Exception) {
                        continue
                    }
                    for (cookie in payload.cookies) {
                        if (cookie.panId == panId && cookie.name.isNotBlank() && isValidCookieName(cookie.name)) {
                            cookies.add(cookie)
                        }
                    }
                }
            } else {
                val envelope = json.decodeFromString(CookieEnvelopeV1.serializer(), text)
                if (envelope.payload.isBlank()) return
                val payloadText = codec.decode(envelope.payload)
                if (payloadText == null) {
                    backupLockedLegacyFile()
                    return
                }
                val payload = json.decodeFromString(CookiePersistPayload.serializer(), payloadText)
                cookies.addAll(payload.cookies.filter { it.name.isNotBlank() && isValidCookieName(it.name) })
                needsMigration = true
            }
        } catch (_: Exception) {
            // Corrupted storage is ignored; valid partitions already parsed are kept.
        }
    }

    private fun persistLocked() {
        val partitions = linkedMapOf<String, String>()
        for ((panId, encoded) in lockedPartitions) {
            if (cookies.none { it.panId == panId }) {
                partitions[panId.name] = encoded
            }
        }
        for ((panId, list) in cookies.groupBy { it.panId }) {
            if (list.isEmpty()) continue
            val payloadText = json.encodeToString(
                CookiePersistPayload.serializer(),
                CookiePersistPayload(cookies = list)
            )
            partitions[panId.name] = codec.encode(payloadText)
        }
        val envelope = CookieEnvelopeV2(version = 2, partitions = partitions)
        AtomicFiles.writeText(file, json.encodeToString(CookieEnvelopeV2.serializer(), envelope))
    }

    private fun backupLockedLegacyFile() {
        try {
            val parent = file.parentFile
            val backup = File(parent, "${file.name}.locked.bak")
            backup.writeBytes(file.readBytes())
        } catch (_: Exception) {
            // Best-effort snapshot; original file stays untouched until next explicit write.
        }
    }

    private fun normalizeDomain(raw: String): String? {
        val domain = raw.trim().lowercase().trimStart('.')
        if (domain.isEmpty() || domain.length > 253) return null
        if (!Regex("^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$").matches(domain)) return null
        return domain
    }

    private fun isValidCookieName(name: String): Boolean =
        name.isNotEmpty() && name.length <= 256 && !containsControlChars(name) && !name.any { it in "=;, \t" }

    private fun containsControlChars(value: String): Boolean = value.any { it.code < 0x20 || it.code == 0x7f }

    private fun matchesDomain(host: String, domain: String, hostOnly: Boolean): Boolean {
        val h = host.lowercase()
        val d = domain.lowercase()
        return if (hostOnly) h == d else h == d || h.endsWith(".$d")
    }

    private fun matchesPath(requestPath: String, cookiePath: String): Boolean {
        val path = cookiePath.ifBlank { "/" }
        if (requestPath == path) return true
        if (!requestPath.startsWith(path)) return false
        return path.endsWith("/") || requestPath.getOrNull(path.length) == '/'
    }
}

/** OkHttp CookieJar bound to exactly one pan partition. */
class PanCookieJar(
    private val panId: PanId,
    private val store: IsolatedCookieStore
) : CookieJar {
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        if (cookies.isEmpty()) return
        val now = System.currentTimeMillis()
        store.saveCookies(
            panId,
            cookies.map { cookie ->
                StoredCookie(
                    panId = panId,
                    name = cookie.name,
                    value = cookie.value,
                    domain = cookie.domain.trimStart('.'),
                    path = cookie.path,
                    expiresAtEpochMs = if (cookie.persistent) cookie.expiresAt else null,
                    secure = cookie.secure,
                    httpOnly = cookie.httpOnly,
                    hostOnly = cookie.hostOnly,
                    createdAtEpochMs = now
                )
            }
        )
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> =
        store.cookiesFor(panId, url).mapNotNull { it.toOkHttpCookie() }

    private fun StoredCookie.toOkHttpCookie(): Cookie? = try {
        val builder = Cookie.Builder()
            .name(name)
            .value(value)
        if (hostOnly) builder.hostOnlyDomain(domain.trimStart('.')) else builder.domain(domain.trimStart('.'))
        builder.path(path.ifBlank { "/" })
        if (secure) builder.secure()
        if (httpOnly) builder.httpOnly()
        expiresAtEpochMs?.let { builder.expiresAt(it) }
        builder.build()
    } catch (_: Exception) {
        null
    }
}
