package com.linkswift.core.model

/**
 * Semantic Version parser and comparator used for in-app update checks.
 *
 * Supported inputs are the version shapes that actually appear in LinkSwift tags and
 * Android `versionName` values:
 *
 * - `v2.0.0`, `2.0.0`, `V2.1.3`
 * - `2.1.0-beta.1`, `2.0.0-r2`, `1.0.0-phase2`
 * - `1.0.0-phase2-debug` (the trailing debug-only `-debug` suffix is stripped)
 * - optional `+build` metadata, which is parsed but ignored for precedence
 *
 * Precedence follows SemVer 2.0.0: numeric `major.minor.patch` comparison first, a release
 * outranks any pre-release of the same core version, and dot-separated pre-release identifiers
 * are compared left to right (numeric identifiers numerically and lower than alphanumeric
 * identifiers, alphanumeric identifiers in ASCII order, a shorter identifier list lower than a
 * longer one with the same prefix). Build metadata never affects precedence.
 *
 * Parsing is strict: anything that is not a valid SemVer (for example `1.0`, `abc`,
 * `21.0.12.1+1`, or a numeric pre-release identifier with a leading zero) returns
 * `null` from [parse].
 */
data class SemVer(
    val major: Int,
    val minor: Int,
    val patch: Int,
    val preRelease: List<String> = emptyList(),
    val buildMetadata: String? = null
) : Comparable<SemVer> {

    init {
        require(major >= 0 && minor >= 0 && patch >= 0) {
            "SemVer numeric components must be non-negative"
        }
        require(preRelease.all { it.isNotEmpty() }) {
            "SemVer pre-release identifiers must not be empty"
        }
    }

    val isPreRelease: Boolean
        get() = preRelease.isNotEmpty()

    fun isNewerThan(other: SemVer): Boolean = compareTo(other) > 0

    fun isOlderThan(other: SemVer): Boolean = compareTo(other) < 0

    override fun compareTo(other: SemVer): Int {
        compareValues(major, other.major).let { if (it != 0) return it }
        compareValues(minor, other.minor).let { if (it != 0) return it }
        compareValues(patch, other.patch).let { if (it != 0) return it }

        return when {
            preRelease.isEmpty() && other.preRelease.isEmpty() -> 0
            preRelease.isEmpty() -> 1
            other.preRelease.isEmpty() -> -1
            else -> comparePreRelease(preRelease, other.preRelease)
        }
    }

    override fun toString(): String = buildString {
        append(major).append('.').append(minor).append('.').append(patch)
        if (preRelease.isNotEmpty()) {
            append('-').append(preRelease.joinToString("."))
        }
        if (!buildMetadata.isNullOrEmpty()) {
            append('+').append(buildMetadata)
        }
    }

    companion object {
        private const val DEBUG_SUFFIX = "-debug"

        private val NUMERIC_CORE = Regex("^(0|[1-9][0-9]*)$")
        private val NUMERIC_IDENTIFIER = Regex("^[0-9]+$")
        private val IDENTIFIER = Regex("^[0-9A-Za-z-]+$")

        /**
         * Parses a raw tag or `versionName` into a [SemVer], or returns `null` when the input
         * is blank, malformed, or otherwise not a valid semantic version.
         */
        fun parse(raw: String?): SemVer? {
            var text = raw?.trim().orEmpty()
            if (text.isEmpty()) return null

            // Common tag prefix (v2.0.0 / V2.0.0).
            if (text.startsWith("v") || text.startsWith("V")) {
                text = text.substring(1)
            }

            // Debug builds append `-debug` through versionNameSuffix. It carries no version
            // meaning, so strip it before pre-release parsing (1.0.0-phase2-debug -> 1.0.0-phase2).
            if (text.endsWith(DEBUG_SUFFIX, ignoreCase = true)) {
                text = text.dropLast(DEBUG_SUFFIX.length)
            }
            if (text.isEmpty()) return null

            var build: String? = null
            val plusIndex = text.indexOf('+')
            if (plusIndex >= 0) {
                build = text.substring(plusIndex + 1)
                text = text.substring(0, plusIndex)
                if (!isValidBuildMetadata(build)) return null
            }

            var preReleaseRaw: String? = null
            val dashIndex = text.indexOf('-')
            if (dashIndex >= 0) {
                preReleaseRaw = text.substring(dashIndex + 1)
                text = text.substring(0, dashIndex)
            }

            val coreParts = text.split('.')
            if (coreParts.size != 3) return null
            val major = parseCore(coreParts[0]) ?: return null
            val minor = parseCore(coreParts[1]) ?: return null
            val patch = parseCore(coreParts[2]) ?: return null

            val preRelease = if (preReleaseRaw == null) {
                emptyList()
            } else {
                parsePreRelease(preReleaseRaw) ?: return null
            }

            return SemVer(
                major = major,
                minor = minor,
                patch = patch,
                preRelease = preRelease,
                buildMetadata = build?.takeIf { it.isNotEmpty() }
            )
        }

        private fun parseCore(part: String): Int? {
            if (!NUMERIC_CORE.matches(part)) return null
            return part.toIntOrNull()
        }

        private fun parsePreRelease(raw: String): List<String>? {
            if (raw.isEmpty()) return null
            val identifiers = raw.split('.')
            val parsed = ArrayList<String>(identifiers.size)
            for (identifier in identifiers) {
                if (identifier.isEmpty() || !IDENTIFIER.matches(identifier)) return null
                // SemVer 2.0.0: numeric pre-release identifiers MUST NOT contain leading zeroes.
                if (NUMERIC_IDENTIFIER.matches(identifier) && identifier.length > 1 && identifier.startsWith('0')) {
                    return null
                }
                parsed.add(identifier)
            }
            return parsed
        }

        private fun isValidBuildMetadata(raw: String): Boolean {
            if (raw.isEmpty()) return false
            return raw.split('.').all { identifier ->
                identifier.isNotEmpty() && IDENTIFIER.matches(identifier)
            }
        }

        private fun comparePreRelease(left: List<String>, right: List<String>): Int {
            val common = minOf(left.size, right.size)
            for (index in 0 until common) {
                val a = left[index]
                val b = right[index]
                val aNumeric = NUMERIC_IDENTIFIER.matches(a)
                val bNumeric = NUMERIC_IDENTIFIER.matches(b)
                val result = when {
                    aNumeric && bNumeric -> compareNumericIdentifiers(a, b)
                    aNumeric -> -1
                    bNumeric -> 1
                    else -> a.compareTo(b)
                }
                if (result != 0) return result
            }
            return left.size.compareTo(right.size)
        }

        private fun compareNumericIdentifiers(a: String, b: String): Int {
            // Validated numeric identifiers have no leading zeroes, so length ordering matches
            // numeric ordering and avoids overflowing Long for arbitrarily long identifiers.
            if (a.length != b.length) return a.length.compareTo(b.length)
            return a.compareTo(b)
        }
    }
}
