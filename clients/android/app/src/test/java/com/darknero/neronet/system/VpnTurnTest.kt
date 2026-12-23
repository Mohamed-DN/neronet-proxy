package com.darknero.neronet.system

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.darknero.neronet.system.VpnTurn.Owner
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class VpnTurnTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()

    // A profile can wait seconds for its gateway's name. The node started meanwhile keeps the VPN.
    @Test
    fun aStartIsRefusedWhenTheOtherOneHadATurnSince() {
        val profileAsked = VpnTurn.turns()
        assertEquals("node", VpnTurn.take(context, Owner.NODE, VpnTurn.turns()) { "node" })
        assertNull(VpnTurn.take(context, Owner.PROFILE, profileAsked) { "profile" })
        assertTrue(VpnTurn.isOf(Owner.NODE))

        assertEquals("profile", VpnTurn.take(context, Owner.PROFILE, VpnTurn.turns()) { "profile" })
        assertFalse(VpnTurn.isOf(Owner.NODE))
        // The kill switch's own interface in between is no reason to refuse the tunnel.
        val retryAsked = VpnTurn.turns()
        VpnTurn.take(context, Owner.PROFILE, retryAsked) { "blocking" }
        assertEquals("tunnel", VpnTurn.take(context, Owner.PROFILE, retryAsked) { "tunnel" })
    }

    @Test
    fun aRefusedInterfaceIsNoTurn() {
        VpnTurn.take(context, Owner.NODE, VpnTurn.turns()) { "node" }
        val turns = VpnTurn.turns()
        assertNull(VpnTurn.take(context, Owner.PROFILE, turns) { null })
        assertEquals(turns, VpnTurn.turns())
        assertTrue(VpnTurn.isOf(Owner.NODE))
    }
}
