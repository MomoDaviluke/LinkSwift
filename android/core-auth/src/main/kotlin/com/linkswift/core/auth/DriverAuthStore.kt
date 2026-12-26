package com.linkswift.core.auth

import com.linkswift.core.model.PanId
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import java.io.File

@Serializable
data class OAuthCredentials(
    val accessToken: String,
    val refreshToken: String? = null,
    val expiresAtEpochMs: Long? = null,
    val extras: Map<String, String> = emptyMap()
)

@Serializable
private data class PanSecretPayload(
    val version: Int = 1,
    val secrets: Map<String, String> = emptyMap()
)

@Serializable
private data class DriverAuthEnvelope(
    val version: Int = 1,
    val pans: Map<String, String> = emptyMap()
)

/**
 * Per-pan encrypted credential store. Each pan's secret map is serialized as a
 * JSON object and encrypted as one envelope; the outer file only contains pan
 * ids and `enc:` / `plain:` envelope strings.
 */
class DriverAuthStore(
    private val file: File,
    private val codec: SecretCodec
) {
    private val lock = Any()
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val pans: MutableMap<PanId, MutableMap<String, String>> = linkedMapOf()
    private val preservedUndecodable: MutableMap<String, String> = linkedMapOf()

    init {
        loadFromDisk()
    }

    fun setSecret(panId: PanId, key: String, value: String?) {
        synchronized(lock) {
        if (key.isBlank()) return
        preservedUndecodable.remove(panId.name)
        val bucket = pans.getOrPut(panId) { mutableMapOf() }
        if (value.isNullOrEmpty()) {
            bucket.remove(key)
            if (bucket.isEmpty()) pans.remove(panId)
        } else {
            bucket[key] = value
        }
        persistLocked()
        }
    }

    fun getSecret(panId: PanId, key: String): String? = synchronized(lock) {
        pans[panId]?.get(key)
    }

    fun getSecrets(panId: PanId): Map<String, String> = synchronized(lock) {
        pans[panId]?.toMap() ?: emptyMap()
    }

    /** Stores a JSON object under a logical key; the serialized JSON is encrypted at rest. */
    fun setJsonObject(panId: PanId, key: String, value: JsonObject?) {
        setSecret(panId, key, value?.toString())
    }

    fun getJsonObject(panId: PanId, key: String): JsonObject? {
        return synchronized(lock) {
        val raw = pans[panId]?.get(key) ?: return null
        try {
            json.parseToJsonElement(raw) as? JsonObject
        } catch (_: Exception) {
            null
        }
        }
    }

    fun saveOAuth(panId: PanId, credentials: OAuthCredentials) {
        val encoded = json.encodeToString(OAuthCredentials.serializer(), credentials)
        setSecret(panId, OAUTH_KEY, encoded)
    }

    fun getOAuth(panId: PanId): OAuthCredentials? {
        return synchronized(lock) {
        val raw = pans[panId]?.get(OAUTH_KEY) ?: return null
        try {
            json.decodeFromString(OAuthCredentials.serializer(), raw)
        } catch (_: Exception) {
            null
        }
        }
    }

    fun saveBaiduAccessToken(token: String) {
        setSecret(PanId.BAIDU, BAIDU_TOKEN_KEY, token.trim())
    }

    fun getBaiduAccessToken(): String = getSecret(PanId.BAIDU, BAIDU_TOKEN_KEY)?.trim().orEmpty()

    /** Clears the stored Baidu token only if it still matches the expired token. */
    fun invalidateBaiduTokenIfMatches(expiredToken: String): Boolean {
        return synchronized(lock) {
        if (expiredToken.isEmpty()) return false
        val stored = pans[PanId.BAIDU]?.get(BAIDU_TOKEN_KEY) ?: return false
        if (stored != expiredToken) return false
        pans[PanId.BAIDU]?.remove(BAIDU_TOKEN_KEY)
        if (pans[PanId.BAIDU]?.isEmpty() == true) pans.remove(PanId.BAIDU)
        persistLocked()
        true
        }
    }

    fun clearPan(panId: PanId): Boolean = synchronized(lock) {
        val removedLive = pans.remove(panId) != null
        val removedLocked = preservedUndecodable.remove(panId.name) != null
        if (removedLive || removedLocked) persistLocked()
        removedLive || removedLocked
    }

    fun clearAll() = synchronized(lock) {
        if (pans.isNotEmpty() || preservedUndecodable.isNotEmpty()) {
            pans.clear()
            preservedUndecodable.clear()
            persistLocked()
        }
    }

    private fun loadFromDisk() {
        val text = AtomicFiles.readText(file) ?: return
        try {
            val envelope = json.decodeFromString(DriverAuthEnvelope.serializer(), text)
            for ((panName, encodedPayload) in envelope.pans) {
                if (encodedPayload.isBlank()) continue
                val payloadText = codec.decode(encodedPayload)
                if (payloadText == null) {
                    // Keep locked ciphertext verbatim so another pan's write cannot wipe it.
                    preservedUndecodable[panName] = encodedPayload
                    continue
                }
                val panId = PanId.entries.firstOrNull { it.name == panName } ?: continue
                val payload = try {
                    json.decodeFromString(PanSecretPayload.serializer(), payloadText)
                } catch (_: Exception) {
                    continue
                }
                if (payload.secrets.isNotEmpty()) {
                    pans[panId] = payload.secrets.toMutableMap()
                }
            }
        } catch (_: Exception) {
            // Corrupted or undecodable storage starts empty; secrets are never logged.
        }
    }

    private fun persistLocked() {
        val encodedPans = linkedMapOf<String, String>().apply {
            putAll(preservedUndecodable)
        }
        for ((panId, bucket) in pans) {
            if (bucket.isEmpty()) continue
            val payloadText = json.encodeToString(PanSecretPayload.serializer(), PanSecretPayload(secrets = bucket.toMap()))
            encodedPans[panId.name] = codec.encode(payloadText)
        }
        val envelope = DriverAuthEnvelope(pans = encodedPans)
        AtomicFiles.writeText(file, json.encodeToString(DriverAuthEnvelope.serializer(), envelope))
    }

    companion object {
        const val BAIDU_TOKEN_KEY = "access_token"
        const val OAUTH_KEY = "oauth"
    }
}
