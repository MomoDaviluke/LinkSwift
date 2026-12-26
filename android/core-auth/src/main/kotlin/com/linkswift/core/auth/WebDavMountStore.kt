package com.linkswift.core.auth

import com.linkswift.core.model.WebDavMountConfig
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import java.util.UUID

const val MAX_WEBDAV_MOUNTS = 16

data class WebDavMountInput(
    val id: String? = null,
    val name: String,
    val baseUrl: String,
    val username: String = "",
    val password: String? = null,
    val keepExistingPassword: Boolean = false,
    val rootPath: String? = "/",
    val accentColor: String? = null
)

data class WebDavMountCredentials(
    val mount: WebDavMountConfig,
    val password: String
)

@Serializable
private data class WebDavMountRecord(
    val id: String,
    val name: String,
    val baseUrl: String,
    val username: String,
    val encryptedPassword: String,
    val rootPath: String,
    val accentColor: String? = null,
    val createdAtEpochMs: Long,
    val updatedAtEpochMs: Long
)

/**
 * WebDAV mount store capped at 16 entries. Passwords are stored as SecretCodec
 * envelopes; `keepExistingPassword` preserves the local encrypted password on
 * config edits / imports when the origin is unchanged.
 */
class WebDavMountStore(
    private val file: File,
    private val codec: SecretCodec,
    private val clock: () -> Long = System::currentTimeMillis
) {
    private val lock = Any()
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private var needsRewriteAfterLoad = false
    private val records: MutableList<WebDavMountRecord> = loadFromDisk()

    init {
        if (needsRewriteAfterLoad) runCatching { persistLocked() }
    }

    fun listPublic(): List<WebDavMountConfig> = synchronized(lock) { records.map(::toPublic) }

    fun getPublic(id: String): WebDavMountConfig? = synchronized(lock) {
        records.firstOrNull { it.id == id }?.let(::toPublic)
    }

    fun getCredentials(id: String): WebDavMountCredentials? {
        return synchronized(lock) {
        val record = records.firstOrNull { it.id == id } ?: return null
        WebDavMountCredentials(toPublic(record), codec.decode(record.encryptedPassword) ?: "")
        }
    }

    fun upsert(input: WebDavMountInput): WebDavMountConfig = synchronized(lock) {
        val rawId = input.id?.trim().orEmpty()
        val existingIndex = if (rawId.isNotEmpty()) records.indexOfFirst { it.id == rawId } else -1
        if (rawId.isNotEmpty() && existingIndex == -1) {
            throw IllegalArgumentException("目标 WebDAV 挂载点不存在")
        }
        val name = normalizeName(input.name)
        val baseUrl = WebDavPath.normalizeWebDavBaseUrl(input.baseUrl)
        val username = normalizeUsername(input.username)
        val rootPath = WebDavPath.normalizeWebDavRootPath(input.rootPath)
        val accentColor = normalizeAccentColor(input.accentColor)
        val key = "$baseUrl::$rootPath"
        val existing = if (existingIndex >= 0) records[existingIndex] else null
        val duplicate = records.any { it.id != existing?.id && "${it.baseUrl}::${it.rootPath}" == key }
        if (duplicate) throw IllegalArgumentException("已存在相同地址和根目录的 WebDAV 挂载点")
        if (existing == null && records.size >= MAX_WEBDAV_MOUNTS) {
            throw IllegalArgumentException("最多支持挂载 $MAX_WEBDAV_MOUNTS 个 WebDAV 服务")
        }
        val encryptedPassword: String = if (existing != null && input.keepExistingPassword) {
            if (WebDavPath.originOf(baseUrl) != WebDavPath.originOf(existing.baseUrl)) {
                throw IllegalArgumentException("修改服务器地址后请重新输入密码")
            }
            existing.encryptedPassword
        } else {
            validatePassword(input.password)?.let { codec.encode(it) } ?: ""
        }
        val now = clock()
        val saved = if (existing != null) {
            existing.copy(
                name = name,
                baseUrl = baseUrl,
                username = username,
                encryptedPassword = encryptedPassword,
                rootPath = rootPath,
                accentColor = accentColor,
                updatedAtEpochMs = maxOf(now, existing.updatedAtEpochMs)
            )
        } else {
            WebDavMountRecord(
                id = UUID.randomUUID().toString(),
                name = name,
                baseUrl = baseUrl,
                username = username,
                encryptedPassword = encryptedPassword,
                rootPath = rootPath,
                accentColor = accentColor,
                createdAtEpochMs = now,
                updatedAtEpochMs = now
            )
        }
        if (existingIndex >= 0) records[existingIndex] = saved else records.add(saved)
        persistLocked()
        toPublic(saved)
    }

    fun remove(id: String): Boolean = synchronized(lock) {
        val removed = records.removeAll { it.id == id }
        if (removed) persistLocked()
        removed
    }

    fun clearAll() = synchronized(lock) {
        if (records.isNotEmpty()) {
            records.clear()
            persistLocked()
        }
    }

    private fun normalizeName(raw: String): String {
        if (raw.any { it.code < 0x20 || it.code == 0x7f }) throw IllegalArgumentException("挂载名称包含非法控制字符")
        val trimmed = raw.trim()
        if (trimmed.length !in 1..48) throw IllegalArgumentException("挂载名称长度需在 1 到 48 个字符之间")
        return trimmed
    }

    private fun normalizeUsername(raw: String): String {
        if (raw.any { it.code < 0x20 || it.code == 0x7f }) throw IllegalArgumentException("用户名包含非法控制字符")
        val trimmed = raw.trim()
        if (trimmed.length > 128) throw IllegalArgumentException("用户名长度不能超过 128 个字符")
        return trimmed
    }

    private fun validatePassword(raw: String?): String? {
        if (raw == null) return null
        if (raw.any { it.code < 0x20 || it.code == 0x7f }) throw IllegalArgumentException("密码包含非法控制字符")
        if (raw.length > 512) throw IllegalArgumentException("密码长度不能超过 512 个字符")
        return raw
    }

    private fun normalizeAccentColor(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        if (!WebDavPath.isValidAccentColor(trimmed)) throw IllegalArgumentException("强调色需为 3 位或 6 位十六进制颜色值")
        return trimmed
    }

    private fun toPublic(record: WebDavMountRecord): WebDavMountConfig = WebDavMountConfig(
        id = record.id,
        name = record.name,
        baseUrl = record.baseUrl,
        username = record.username,
        rootPath = record.rootPath,
        hasPassword = record.encryptedPassword.isNotEmpty(),
        accentColor = record.accentColor,
        createdAtEpochMs = record.createdAtEpochMs,
        updatedAtEpochMs = record.updatedAtEpochMs
    )

    private fun loadFromDisk(): MutableList<WebDavMountRecord> {
        val result = mutableListOf<WebDavMountRecord>()
        val text = AtomicFiles.readText(file) ?: return result
        val rawList = try {
            json.decodeFromString(ListSerializerHolder.serializer, text)
        } catch (_: Exception) {
            return result
        }
        val seenIds = mutableSetOf<String>()
        val seenKeys = mutableSetOf<String>()
        var needsRewrite = false
        val now = clock()
        for (raw in rawList) {
            if (result.size >= MAX_WEBDAV_MOUNTS) break
            val id = raw.id.trim()
            if (id.isEmpty() || id.length > 64 || id in seenIds) continue
            try {
                val name = normalizeName(raw.name)
                val baseUrl = WebDavPath.normalizeWebDavBaseUrl(raw.baseUrl)
                val username = normalizeUsername(raw.username)
                val rootPath = WebDavPath.normalizeWebDavRootPath(raw.rootPath)
                val accentColor = raw.accentColor?.takeIf { WebDavPath.isValidAccentColor(it) }?.trim()
                val key = "$baseUrl::$rootPath"
                if (!seenKeys.add(key)) continue
                var encryptedPassword = ""
                val stored = raw.encryptedPassword
                if (stored.isNotEmpty() && SecretCodec.isEncodedSecret(stored)) {
                    if (stored.startsWith(SecretCodec.PLAIN_PREFIX) && codec.isEncryptionAvailable()) {
                        val decoded = codec.decode(stored)
                        if (decoded != null) {
                            encryptedPassword = codec.encode(decoded)
                            if (encryptedPassword != stored) needsRewrite = true
                        } else {
                            encryptedPassword = stored
                        }
                    } else {
                        encryptedPassword = stored
                    }
                }
                seenIds.add(id)
                result.add(
                    WebDavMountRecord(
                        id = id,
                        name = name,
                        baseUrl = baseUrl,
                        username = username,
                        encryptedPassword = encryptedPassword,
                        rootPath = rootPath,
                        accentColor = accentColor,
                        createdAtEpochMs = if (raw.createdAtEpochMs > 0) raw.createdAtEpochMs else now,
                        updatedAtEpochMs = if (raw.updatedAtEpochMs > 0) raw.updatedAtEpochMs else now
                    )
                )
            } catch (_: Exception) {
                // Skip invalid persisted entries without failing startup.
            }
        }
        needsRewriteAfterLoad = needsRewrite
        return result
    }

    private fun persistLocked() {
        AtomicFiles.writeText(
            file,
            json.encodeToString(ListSerializerHolder.serializer, records.toList())
        )
    }

    private object ListSerializerHolder {
        val serializer = kotlinx.serialization.builtins.ListSerializer(WebDavMountRecord.serializer())
    }
}
