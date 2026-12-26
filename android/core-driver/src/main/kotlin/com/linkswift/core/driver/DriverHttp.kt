package com.linkswift.core.driver

import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.net.URI
import java.net.URLDecoder
import java.util.Base64
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal val DriverJson = Json { ignoreUnknownKeys = true; isLenient = true }

internal fun JsonElement?.asObjectOrNull(): JsonObject? = this as? JsonObject

internal fun JsonElement?.asArrayOrNull(): JsonArray? = this as? JsonArray

internal fun JsonObject?.string(key: String): String? {
    val element = this?.get(key) ?: return null
    if (element is JsonNull) return null
    return (element as? JsonPrimitive)?.content
}

internal fun JsonObject?.long(key: String): Long? {
    val element = this?.get(key) ?: return null
    val primitive = element as? JsonPrimitive ?: return null
    if (primitive is JsonNull) return null
    return primitive.longOrNull ?: primitive.content.trim().toLongOrNull()
}

internal fun JsonObject?.int(key: String): Int? = long(key)?.toInt()

internal fun JsonObject?.double(key: String): Double? {
    val element = this?.get(key) ?: return null
    val primitive = element as? JsonPrimitive ?: return null
    if (primitive is JsonNull) return null
    return primitive.doubleOrNull ?: primitive.content.trim().toDoubleOrNull()
}

internal fun JsonObject?.bool(key: String): Boolean? {
    val element = this?.get(key) ?: return null
    val primitive = element as? JsonPrimitive ?: return null
    if (primitive is JsonNull) return null
    return primitive.booleanOrNull
}

internal suspend fun Call.awaitDriverResponse(): Response = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { runCatching { cancel() } }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (continuation.isActive) continuation.resumeWithException(e)
        }

        override fun onResponse(call: Call, response: Response) {
            if (continuation.isActive) {
                continuation.resume(response) { response.close() }
            } else {
                runCatching { response.close() }
            }
        }
    })
}

internal suspend fun Response.readBoundedText(maxBytes: Int = 4 * 1024 * 1024): String =
    withContext(Dispatchers.IO) {
        val body = body ?: return@withContext ""
        val declared = body.contentLength()
        if (declared > maxBytes) {
            throw DriverError(DriverErrorCode.UNKNOWN, "WebDAV 响应体积超出安全上限，已拒绝读取", retryable = false)
        }
        val stream = body.byteStream()
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        var total = 0
        stream.use {
            while (true) {
                val read = it.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                total += read
                if (total > maxBytes) {
                    throw DriverError(DriverErrorCode.UNKNOWN, "WebDAV 响应体积超出安全上限，已拒绝读取", retryable = false)
                }
                out.write(buffer, 0, read)
            }
        }
        out.toString(Charsets.UTF_8.name())
    }

internal suspend fun Response.readBodyText(): String = withContext(Dispatchers.IO) {
    body?.string().orEmpty()
}

internal suspend fun OkHttpClient.executeDriverRequest(request: Request): Response =
    newCall(request).awaitDriverResponse()

internal fun driverNetworkError(label: String, cause: Throwable? = null): DriverError =
    if (cause is java.net.SocketTimeoutException || cause is java.io.InterruptedIOException) {
        DriverError(DriverErrorCode.NETWORK, "$label 请求超时，请稍后重试", retryable = true, cause = cause)
    } else {
        DriverError(DriverErrorCode.NETWORK, "$label 网络请求失败，请稍后重试", retryable = true, cause = cause)
    }
