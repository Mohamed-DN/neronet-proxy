package com.darknero.neronet.node

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VpnPlanTest {

    private val signedIn = NodeStatus(
        phase = NodePhase.DISCONNECTED, nodeId = "pk_0123456789abcdef", overlay = "100.64.3.9", meshPrefix = "100.64.0.0/10",
    )

    @Test
    fun withoutAnExitTheInterfaceCarriesTheMeshAndNothingElse() {
        val plan = VpnPlan.from(signedIn)!!
        assertEquals(listOf("100.64.3.9/32"), plan.addresses.map { it.toString() })
        assertEquals(listOf("100.64.0.0/10"), plan.routes.map { it.toString() })
        assertFalse(plan.fullTunnel)
    }

    @Test
    fun withAnExitItCarriesEverythingOverIPv4AndIPv6() {
        val plan = VpnPlan.from(signedIn.copy(exit = "Home exit"))!!
        assertTrue(plan.fullTunnel)
        assertEquals(listOf("100.64.0.0/10", "0.0.0.0/0", "::/0"), plan.routes.map { it.toString() })
    }

    @Test
    fun meshNamesAreAnsweredAtTheMeshResolverInsideTheMeshRange() {
        val plan = VpnPlan.from(signedIn)!!
        assertEquals(listOf("100.100.100.100"), plan.dnsServers)
        assertEquals(listOf("mesh"), plan.searchDomains)
        // The resolver is reached through the interface: its address must be inside what the interface routes.
        val mesh = plan.routes.first()
        val resolver = plan.dnsServers.single().split('.').map { it.toInt() }
        val prefix = mesh.address.split('.').map { it.toInt() }
        val mask = (-1 shl (32 - mesh.bits))
        fun asInt(p: List<Int>) = (p[0] shl 24) or (p[1] shl 16) or (p[2] shl 8) or p[3]
        assertEquals(asInt(prefix) and mask, asInt(resolver) and mask)
    }

    @Test
    fun theMtuIsSmallEnoughForAnyMobilePath() {
        assertEquals(1280, VpnPlan.from(signedIn)!!.mtu)
    }

    @Test
    fun noAddressMeansNoPlan() {
        assertNull(VpnPlan.from(NodeStatus()))
        assertNull(VpnPlan.from(signedIn.copy(overlay = "")))
        assertNull(VpnPlan.from(signedIn.copy(meshPrefix = "")))
        assertNull(VpnPlan.from(signedIn.copy(meshPrefix = "not a prefix")))
    }

    @Test
    fun cidrParsingTakesOnlyAddressSlashBits() {
        assertEquals(Cidr("100.64.0.0", 10), Cidr.parse("100.64.0.0/10"))
        assertNull(Cidr.parse("100.64.0.0"))
        assertNull(Cidr.parse("100.64.0.0/x"))
        assertNull(Cidr.parse("a/b/c"))
    }

    @Test
    fun theNodesWordsForAPhaseAreKnownAndAnythingElseIsAFailure() {
        for (phase in NodePhase.entries) assertEquals(phase, NodePhase.parse(phase.name.lowercase()))
        assertEquals(NodePhase.FAILED, NodePhase.parse("something new"))
        assertEquals(NodePhase.FAILED, NodePhase.parse(""))
    }
}
