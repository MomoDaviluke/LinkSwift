package com.linkswift.core.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SemVerTest {

    @Test
    fun parsesVersionWithAndWithoutVPrefix() {
        val prefixed = SemVer.parse("v2.0.0")
        val plain = SemVer.parse("2.0.0")
        assertNotNull(prefixed)
        assertNotNull(plain)
        assertEquals(2, prefixed!!.major)
        assertEquals(0, prefixed.minor)
        assertEquals(0, prefixed.patch)
        assertEquals(plain, prefixed)
        assertEquals(plain, SemVer.parse("V2.0.0"))
        assertFalse(prefixed.isPreRelease)
    }

    @Test
    fun parsesPrereleaseAndBuildMetadata() {
        val beta = SemVer.parse("2.1.0-beta.1")!!
        assertEquals(listOf("beta", "1"), beta.preRelease)
        assertTrue(beta.isPreRelease)
        assertNull(beta.buildMetadata)
        assertEquals("2.1.0-beta.1", beta.toString())

        val withBuild = SemVer.parse("v2.1.0-beta.1+exp.sha.5114f85")!!
        assertEquals(listOf("beta", "1"), withBuild.preRelease)
        assertEquals("exp.sha.5114f85", withBuild.buildMetadata)
        assertEquals("2.1.0-beta.1+exp.sha.5114f85", withBuild.toString())

        val buildOnly = SemVer.parse("2.0.0+2026.12-build")!!
        assertTrue(buildOnly.preRelease.isEmpty())
        assertEquals("2026.12-build", buildOnly.buildMetadata)
        assertNull(SemVer.parse("2.0.0+"))
        assertNull(SemVer.parse("2.0.0+meta..1"))
    }

    @Test
    fun stripsTrailingDebugSuffixUsedByDebugBuilds() {
        val phase2 = SemVer.parse("1.0.0-phase2-debug")!!
        assertEquals(SemVer.parse("1.0.0-phase2"), phase2)
        assertEquals(listOf("phase2"), phase2.preRelease)

        val releaseDebug = SemVer.parse("2.0.0-debug")!!
        assertEquals(SemVer.parse("2.0.0"), releaseDebug)
        assertFalse(releaseDebug.isPreRelease)

        assertEquals(SemVer.parse("2.0.0"), SemVer.parse("2.0.0-DEBUG"))
        assertEquals(SemVer.parse("1.0.0-phase2"), SemVer.parse("v1.0.0-phase2-debug"))
    }

    @Test
    fun parsesRevisionStyleTagAsPrereleaseIdentifier() {
        val revision = SemVer.parse("2.0.0-r2")!!
        assertEquals(listOf("r2"), revision.preRelease)
        assertEquals(SemVer(2, 0, 0, listOf("r2")), revision)
        assertTrue(SemVer.parse("2.0.0")!! > revision)
        assertFalse(revision > SemVer.parse("2.0.0")!!)
    }

    @Test
    fun ordersCoreVersionComponentsNumerically() {
        assertTrue(SemVer.parse("2.0.0")!! > SemVer.parse("1.9.9")!!)
        assertTrue(SemVer.parse("1.10.0")!! > SemVer.parse("1.2.0")!!)
        assertTrue(SemVer.parse("2.1.0")!! > SemVer.parse("2.0.9")!!)
        assertTrue(SemVer.parse("2.0.1")!! > SemVer.parse("2.0.0")!!)
        assertEquals(0, SemVer.parse("2.0.0")!!.compareTo(SemVer.parse("2.0.0")!!))
        assertEquals(0, SemVer.parse("v2.0.0")!!.compareTo(SemVer.parse("2.0.0")!!))
    }

    @Test
    fun sortsMixedVersionsInAscendingOrder() {
        val versions = listOf(
            "2.0.0",
            "1.0.0-phase2-debug",
            "2.1.0-beta.1",
            "2.0.0-rc.1",
            "1.10.0",
            "v2.0.0-r2"
        ).map { SemVer.parse(it)!! }

        val sorted = versions.sorted().map { it.toString() }
        assertEquals(
            listOf(
                "1.0.0-phase2",
                "1.10.0",
                "2.0.0-r2",
                "2.0.0-rc.1",
                "2.0.0",
                "2.1.0-beta.1"
            ),
            sorted
        )
    }

    @Test
    fun releaseOutranksPrereleaseOfSameCore() {
        val release = SemVer.parse("2.0.0")!!
        val rc = SemVer.parse("2.0.0-rc.1")!!
        val beta = SemVer.parse("2.0.0-beta.2")!!
        val alpha = SemVer.parse("2.0.0-alpha")!!
        assertTrue(release > rc)
        assertTrue(rc > beta)
        assertTrue(beta > alpha)
        assertTrue(rc > SemVer.parse("2.0.0-r2")!!)
    }

    @Test
    fun comparesPrereleaseIdentifiersPerSemVerPrecedence() {
        val ordered = listOf(
            "2.0.0-alpha",
            "2.0.0-alpha.1",
            "2.0.0-alpha.beta",
            "2.0.0-beta",
            "2.0.0-beta.2",
            "2.0.0-beta.11",
            "2.0.0-rc.1",
            "2.0.0"
        ).map { SemVer.parse(it)!! }

        for (index in 0 until ordered.lastIndex) {
            assertTrue(
                "${ordered[index]} < ${ordered[index + 1]}",
                ordered[index] < ordered[index + 1]
            )
        }
        assertEquals(ordered.map { it.toString() }, ordered.sorted().map { it.toString() })
    }

    @Test
    fun comparesNumericPrereleaseIdentifiersByValue() {
        assertTrue(SemVer.parse("1.0.0-2")!! < SemVer.parse("1.0.0-10")!!)
        assertTrue(SemVer.parse("1.0.0-0")!! < SemVer.parse("1.0.0-1")!!)
        // Numeric identifiers always have lower precedence than alphanumeric identifiers.
        assertTrue(SemVer.parse("1.0.0-1")!! < SemVer.parse("1.0.0-alpha")!!)
        assertTrue(SemVer.parse("1.0.0-999")!! < SemVer.parse("1.0.0-a")!!)
    }

    @Test
    fun handlesVeryLargeNumericPrereleaseIdentifiersWithoutOverflow() {
        val smaller = SemVer.parse("1.0.0-99999999999999999999")!!
        val larger = SemVer.parse("1.0.0-100000000000000000000")!!
        assertTrue(smaller < larger)
    }

    @Test
    fun shorterPrereleaseIdentifierListIsLowerWhenPrefixMatches() {
        assertTrue(SemVer.parse("1.0.0-alpha")!! < SemVer.parse("1.0.0-alpha.1")!!)
        assertTrue(SemVer.parse("1.0.0-alpha.1")!! < SemVer.parse("1.0.0-alpha.1.1")!!)
        assertTrue(SemVer.parse("1.0.0-alpha.1")!! < SemVer.parse("1.0.0-alpha.2")!!)
    }

    @Test
    fun ignoresBuildMetadataForPrecedence() {
        val a = SemVer.parse("2.0.0+build.1")!!
        val b = SemVer.parse("2.0.0+build.2")!!
        assertEquals(0, a.compareTo(b))
        assertFalse(a > b)
        assertFalse(b > a)
        assertEquals(0, a.compareTo(SemVer.parse("2.0.0")!!))

        val rc1 = SemVer.parse("2.0.0-rc.1+001")!!
        val rc2 = SemVer.parse("2.0.0-rc.1+002")!!
        assertEquals(0, rc1.compareTo(rc2))
        assertTrue(rc1 < SemVer.parse("2.0.0")!!)
        assertTrue(rc1 < SemVer.parse("2.0.0-rc.2")!!)
    }

    @Test
    fun debugAndPhase2VersionDetectsNewStableRelease() {
        val current = SemVer.parse("1.0.0-phase2-debug")!!
        val latest = SemVer.parse("v2.0.0")!!
        assertTrue(latest.isNewerThan(current))
        assertTrue(current.isOlderThan(latest))
        assertFalse(SemVer.parse("2.0.0-debug")!!.isNewerThan(SemVer.parse("2.0.0")!!))
        assertEquals(0, SemVer.parse("2.0.0-debug")!!.compareTo(SemVer.parse("2.0.0")!!))
    }

    @Test
    fun returnsNullForInvalidVersionStrings() {
        val invalid = listOf(
            "",
            "   ",
            "abc",
            "1",
            "1.0",
            "1.0.0.0",
            "21.0.12.1+1",
            "nightly-build",
            "v",
            "V",
            "vv2.0.0",
            "version2.0.0",
            "1.a.0",
            "1.0.x",
            "-1.0.0",
            "01.0.0",
            "1.00.0",
            "1.0.00",
            "1.0.0-",
            "1.0.0+",
            "1.0.0-01",
            "1.0.0-alpha..1",
            "1.0.0-alpha_1",
            "1.0.0-alpha+build..1",
            "1.0.0-alpha beta",
            "1.0.0-\u0000",
            "2026-12-26T00:00:00Z"
        )
        for (raw in invalid) {
            assertNull("expected invalid: <$raw>", SemVer.parse(raw))
        }
        assertNull(SemVer.parse(null))
    }

    @Test
    fun acceptsLargeCoreNumbersOnlyWithinIntRange() {
        val parsed = SemVer.parse("2147483647.0.0")
        assertNotNull(parsed)
        assertEquals(Int.MAX_VALUE, parsed!!.major)
        assertNull(SemVer.parse("2147483648.0.0"))
    }

    @Test
    fun equalPrecedenceVersionsStillExposeBuildMetadataInEquality() {
        val a = SemVer.parse("2.0.0+aaa")!!
        val b = SemVer.parse("2.0.0+bbb")!!
        assertEquals(0, a.compareTo(b))
        assertFalse(a == b)
        assertEquals(a, SemVer.parse("v2.0.0+aaa"))
    }
}
