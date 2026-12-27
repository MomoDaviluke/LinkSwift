package com.linkswift.core.model

import java.net.InetAddress
import java.net.UnknownHostException

object PublicAddress {
    fun blocked(hostname: String): Boolean {
        val host = hostname.lowercase().trim().removeSurrounding("[", "]").trimEnd('.')
        if (host.isEmpty() || host == "localhost" || host.endsWith(".localhost")) return true
        // Reject ambiguous numeric forms without doing DNS on the UI thread.
        if (':' !in host) {
            val fields = host.split('.')
            if (!fields.all { it.all(Char::isDigit) || it.startsWith("0x") }) return false
            if (fields.size != 4 || fields.any { it.toIntOrNull() !in 0..255 || it.toInt().toString() != it }) return true
        }
        return try {
            blocked(InetAddress.getByName(host))
        } catch (_: UnknownHostException) {
            true
        }
    }

    fun blocked(ip: InetAddress): Boolean {
        if (ip.isAnyLocalAddress || ip.isLoopbackAddress || ip.isLinkLocalAddress ||
            ip.isSiteLocalAddress || ip.isMulticastAddress) return true
        val bytes = ip.address
        val first = bytes[0].toInt() and 255
        return if (bytes.size == 4) {
            first == 0 || first >= 240 || (first == 100 && (bytes[1].toInt() and 255) in 64..127)
        } else {
            first in 252..253 || bytes.take(12).all { it == 0.toByte() }
        }
    }

    fun checked(addresses: List<InetAddress>): List<InetAddress> {
        if (addresses.any { blocked(it) }) throw UnknownHostException("下载地址指向受限网络")
        return addresses
    }
}
