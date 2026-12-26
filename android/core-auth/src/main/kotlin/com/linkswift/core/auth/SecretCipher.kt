package com.linkswift.core.auth

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Platform encryption boundary. Implementations must produce Base64(IV + ciphertext)
 * for AES-GCM; tests inject a deterministic fake implementation.
 */
interface SecretCipher {
    val isAvailable: Boolean
    fun encrypt(plaintext: String): String
    fun decrypt(encoded: String): String
}

/**
 * Android Keystore AES/GCM/NoPadding 256-bit cipher with a random 12-byte IV
 * prepended to the ciphertext. Never logs keys, plaintext or file paths.
 */
class AndroidKeystoreCipher(
    private val keyAlias: String = "linkswift.android.master.v1"
) : SecretCipher {
    private val keyStore: KeyStore? = try {
        KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    } catch (_: Exception) {
        null
    }

    override val isAvailable: Boolean
        get() = keyStore != null

    private fun getOrCreateKey(): SecretKey {
        val store = keyStore ?: throw IllegalStateException("AndroidKeyStore unavailable")
        (store.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        synchronized(keyLock) {
            (store.getKey(keyAlias, null) as? SecretKey)?.let { return it }
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            val spec = KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build()
            generator.init(spec)
            return generator.generateKey()
        }
    }

    override fun encrypt(plaintext: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        require(iv.size == IV_BYTES) { "Unexpected GCM IV size" }
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
        return Base64.encodeToString(combined, Base64.NO_WRAP)
    }

    override fun decrypt(encoded: String): String {
        val combined = Base64.decode(encoded, Base64.DEFAULT)
        require(combined.size > IV_BYTES) { "Invalid ciphertext envelope" }
        val iv = combined.copyOfRange(0, IV_BYTES)
        val ciphertext = combined.copyOfRange(IV_BYTES, combined.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(TAG_BITS, iv))
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    private companion object {
        /** Object-level lock serializes first-time key generation across all cipher instances. */
        val keyLock = Any()
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}

/**
 * `enc:<base64>` / `plain:<base64>` envelope codec. If encryption is unavailable
 * it falls back to the `plain:` envelope and emits one sanitized warning per
 * codec instance; no secret, key or path ever reaches the warning text.
 */
class SecretCodec(
    private val cipher: SecretCipher? = null,
    private val scope: String = "credentials",
    private val onWarning: (String) -> Unit = {}
) {
    private val warned = AtomicBoolean(false)

    fun isEncryptionAvailable(): Boolean = cipher?.isAvailable == true

    fun encode(plaintext: String): String {
        if (plaintext.isEmpty()) return ""
        if (isEncryptionAvailable()) {
            try {
                return ENC_PREFIX + cipher!!.encrypt(plaintext)
            } catch (_: Exception) {
                warnOnce("$scope：凭据加密不可用，已使用降级编码保存")
            }
        } else {
            warnOnce("$scope：系统安全存储不可用，已使用降级编码保存")
        }
        val encoded = java.util.Base64.getEncoder().encodeToString(plaintext.toByteArray(Charsets.UTF_8))
        return PLAIN_PREFIX + encoded
    }

    fun decode(encoded: String?): String? {
        if (encoded == null) return null
        if (encoded.isEmpty()) return ""
        return when {
            encoded.startsWith(ENC_PREFIX) -> {
                val body = encoded.removePrefix(ENC_PREFIX)
                if (!isEncryptionAvailable()) {
                    warnOnce("$scope：系统安全存储不可用，无法解密已保存凭据")
                    null
                } else {
                    try {
                        cipher!!.decrypt(body)
                    } catch (_: Exception) {
                        warnOnce("$scope：已保存凭据无法解密，请重新登录或重新填写")
                        null
                    }
                }
            }
            encoded.startsWith(PLAIN_PREFIX) -> {
                val body = encoded.removePrefix(PLAIN_PREFIX)
                try {
                    String(java.util.Base64.getDecoder().decode(body), Charsets.UTF_8)
                } catch (_: Exception) {
                    body
                }
            }
            else -> null
        }
    }

    private fun warnOnce(message: String) {
        if (warned.compareAndSet(false, true)) {
            runCatching { onWarning(message) }
        }
    }

    companion object {
        const val ENC_PREFIX = "enc:"
        const val PLAIN_PREFIX = "plain:"

        fun isEncodedSecret(value: String): Boolean =
            value.startsWith(ENC_PREFIX) || value.startsWith(PLAIN_PREFIX)
    }
}
