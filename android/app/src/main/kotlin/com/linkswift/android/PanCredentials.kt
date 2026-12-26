package com.linkswift.android

import com.linkswift.core.auth.DriverAuthStore
import com.linkswift.core.driver.AliyunCredentials
import com.linkswift.core.driver.GuangyaCredentials
import com.linkswift.core.driver.Pan123Credentials
import com.linkswift.core.driver.XunleiCredentials
import com.linkswift.core.model.PanId
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json

/** Auth-flow classification for every supported cloud pan. */
object PanAuthKinds {
    val COOKIE_PANS: List<PanId> = listOf(
        PanId.QUARK,
        PanId.UC,
        PanId.TCLOUD,
        PanId.MCLOUD
    )

    val TOKEN_PANS: List<PanId> = listOf(
        PanId.BAIDU,
        PanId.ALIYUN,
        PanId.PAN123,
        PanId.XUNLEI,
        PanId.GUANGYA
    )

    /** The nine directory-browsing cloud pans (everything except Lanzou share mode). */
    val DIRECTORY_PANS: List<PanId> = listOf(
        PanId.QUARK,
        PanId.BAIDU,
        PanId.UC,
        PanId.ALIYUN,
        PanId.PAN123,
        PanId.TCLOUD,
        PanId.MCLOUD,
        PanId.XUNLEI,
        PanId.GUANGYA
    )

    val AUTH_PANS: List<PanId> get() = DIRECTORY_PANS

    fun isTokenPan(panId: PanId): Boolean = panId in TOKEN_PANS

    fun isCookiePan(panId: PanId): Boolean = panId in COOKIE_PANS
}

/** Raw user-entered token credentials for any of the five token-authenticated pans. */
data class TokenCredentialInput(
    val accessToken: String,
    val refreshToken: String? = null,
    val loginUuid: String? = null,
    val clientId: String? = null,
    val deviceId: String? = null,
    val captchaToken: String? = null
)

/** Pure validation/normalization for token credential entry forms. */
object PanTokenCredentialRules {
    const val MAX_TOKEN_LENGTH = 4096
    const val MAX_META_LENGTH = 2048
    private val ILLEGAL_CHARS = Regex("[\\s\\x00-\\x1f\\x7f]")

    fun normalize(panId: PanId, input: TokenCredentialInput): TokenCredentialInput {
        require(PanAuthKinds.isTokenPan(panId)) { "该网盘不需要 Token 凭据" }
        val accessToken = cleanRequired(input.accessToken, "${panId.displayName}访问令牌")
        val refreshToken = cleanOptional(input.refreshToken, "refresh_token")
        val loginUuid = cleanOptional(input.loginUuid, "loginUuid")
        val clientId = cleanOptional(input.clientId, "client_id")
        val deviceId = cleanOptional(input.deviceId, "device_id")
        val captchaToken = cleanOptional(input.captchaToken, "captcha_token")
        return TokenCredentialInput(
            accessToken = accessToken,
            refreshToken = refreshToken.takeIf { panId == PanId.ALIYUN || panId == PanId.XUNLEI },
            loginUuid = loginUuid.takeIf { panId == PanId.PAN123 },
            clientId = clientId.takeIf { panId == PanId.XUNLEI },
            deviceId = deviceId.takeIf { panId == PanId.XUNLEI || panId == PanId.GUANGYA },
            captchaToken = captchaToken.takeIf { panId == PanId.GUANGYA }
        )
    }

    private fun cleanRequired(raw: String, label: String): String {
        val value = raw.trim()
        require(value.isNotEmpty()) { "请输入$label" }
        require(value.length <= MAX_TOKEN_LENGTH) { "$label 过长" }
        require(!ILLEGAL_CHARS.containsMatchIn(value)) { "$label 格式不合法" }
        return value
    }

    private fun cleanOptional(raw: String?, label: String): String? {
        val value = raw?.trim().orEmpty()
        if (value.isEmpty()) return null
        require(value.length <= MAX_META_LENGTH) { "$label 过长" }
        require(!ILLEGAL_CHARS.containsMatchIn(value)) { "$label 格式不合法" }
        return value
    }
}

/**
 * Encrypted token credential facade over [DriverAuthStore]. All structured
 * credentials are serialized to JSON and stored under the pan's encrypted
 * secret bucket; writes are serialized by a mutex and always run on an IO
 * dispatcher so token refresh write-backs never block the main thread.
 */
class PanCredentialStore(
    private val authStore: DriverAuthStore,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO
) {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val writeMutex = Mutex()

    fun getBaiduAccessToken(): String = authStore.getBaiduAccessToken()

    suspend fun invalidateBaiduTokenIfMatches(expiredToken: String): Boolean =
        write { authStore.invalidateBaiduTokenIfMatches(expiredToken) }

    suspend fun getAliyunCredentials(): AliyunCredentials? = withContext(ioDispatcher) {
        decode(AliyunCredentials.serializer(), authStore.getSecret(PanId.ALIYUN, CREDENTIALS_KEY))
    }

    suspend fun saveAliyunCredentials(credentials: AliyunCredentials) {
        write {
            authStore.setSecret(
                PanId.ALIYUN,
                CREDENTIALS_KEY,
                encode(AliyunCredentials.serializer(), credentials)
            )
        }
    }

    suspend fun getPan123Credentials(): Pan123Credentials? = withContext(ioDispatcher) {
        decode(Pan123Credentials.serializer(), authStore.getSecret(PanId.PAN123, CREDENTIALS_KEY))
    }

    suspend fun savePan123Credentials(credentials: Pan123Credentials) {
        write {
            authStore.setSecret(
                PanId.PAN123,
                CREDENTIALS_KEY,
                encode(Pan123Credentials.serializer(), credentials)
            )
        }
    }

    fun getXunleiCredentials(): XunleiCredentials? =
        decode(XunleiCredentials.serializer(), authStore.getSecret(PanId.XUNLEI, CREDENTIALS_KEY))

    suspend fun saveXunleiCredentials(credentials: XunleiCredentials) {
        write {
            authStore.setSecret(
                PanId.XUNLEI,
                CREDENTIALS_KEY,
                encode(XunleiCredentials.serializer(), credentials)
            )
        }
    }

    fun getGuangyaCredentials(): GuangyaCredentials? =
        decode(GuangyaCredentials.serializer(), authStore.getSecret(PanId.GUANGYA, CREDENTIALS_KEY))

    suspend fun saveGuangyaCredentials(credentials: GuangyaCredentials) {
        write {
            authStore.setSecret(
                PanId.GUANGYA,
                CREDENTIALS_KEY,
                encode(GuangyaCredentials.serializer(), credentials)
            )
        }
    }

    suspend fun getTcloudToken(): String? = withContext(ioDispatcher) {
        authStore.getSecret(PanId.TCLOUD, TCLOUD_TOKEN_KEY)?.trim()?.takeIf { it.isNotEmpty() }
    }

    suspend fun saveTcloudToken(token: String) {
        write { authStore.setSecret(PanId.TCLOUD, TCLOUD_TOKEN_KEY, token.trim()) }
    }

    suspend fun clearTcloudToken() {
        write { authStore.setSecret(PanId.TCLOUD, TCLOUD_TOKEN_KEY, null) }
    }

    suspend fun saveTokenCredentials(panId: PanId, input: TokenCredentialInput) {
        val normalized = PanTokenCredentialRules.normalize(panId, input)
        when (panId) {
            PanId.BAIDU -> write { authStore.saveBaiduAccessToken(normalized.accessToken) }
            PanId.ALIYUN -> saveAliyunCredentials(
                AliyunCredentials(
                    accessToken = normalized.accessToken,
                    refreshToken = normalized.refreshToken
                )
            )
            PanId.PAN123 -> savePan123Credentials(
                Pan123Credentials(
                    authorToken = normalized.accessToken,
                    loginUuid = normalized.loginUuid
                )
            )
            PanId.XUNLEI -> saveXunleiCredentials(
                XunleiCredentials(
                    accessToken = normalized.accessToken,
                    refreshToken = normalized.refreshToken,
                    clientId = normalized.clientId,
                    deviceId = normalized.deviceId
                )
            )
            PanId.GUANGYA -> saveGuangyaCredentials(
                GuangyaCredentials(
                    accessToken = normalized.accessToken,
                    captchaToken = normalized.captchaToken,
                    deviceId = normalized.deviceId
                )
            )
            else -> throw IllegalArgumentException("该网盘不需要 Token 凭据")
        }
    }

    suspend fun clearPan(panId: PanId): Boolean = write { authStore.clearPan(panId) }

    private suspend fun <T> write(block: () -> T): T = withContext(ioDispatcher) {
        writeMutex.withLock { block() }
    }

    private fun <T> encode(serializer: KSerializer<T>, value: T): String =
        json.encodeToString(serializer, value)

    private fun <T> decode(serializer: KSerializer<T>, raw: String?): T? {
        if (raw.isNullOrBlank()) return null
        return try {
            json.decodeFromString(serializer, raw)
        } catch (_: Exception) {
            null
        }
    }

    private companion object {
        const val CREDENTIALS_KEY = "token_credentials"
        const val TCLOUD_TOKEN_KEY = "tcloud_access_token"
    }
}
