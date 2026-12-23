package com.darknero.neronet.system

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.darknero.neronet.system.VpnTurn.Owner
import java.util.Collections
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class VpnTurnTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val android = VpnTurn.ownVpns

    /** Android's list: it has every new interface at once, unless a test says otherwise. */
    @Volatile
    private var listed = emptySet<Pair<Any, String?>>()

    @Before
    fun setUp() {
        VpnTurn.ended(Owner.NODE)
        VpnTurn.ended(Owner.PROFILE)
        VpnTurn.ownVpns = { listed }
    }

    @After
    fun tearDown() {
        VpnTurn.ownVpns = android
    }

    private fun <T : Any> takeAndList(by: Owner, since: Int, what: T): T? = VpnTurn.take(context, by, since) {
        listed = setOf("network" to "$what")
        what
    }

    @Test
    fun aStartWaitsForAndroidToListItAndForTheLastOneToBeGone() {
        val events = Collections.synchronizedList(mutableListOf<String>())
        listed = setOf("old network" to "tun0")
        val slowAndroid = thread {
            Thread.sleep(300)
            events += "old gone"
            listed = emptySet()
            while ("made" !in events) Thread.sleep(5)
            Thread.sleep(300)
            events += "new listed"
            listed = setOf("new network" to "tun0")
        }
        VpnTurn.take(context, Owner.PROFILE, VpnTurn.turns()) { events += "made"; "tunnel" }
        events += "returned"
        slowAndroid.join()
        assertEquals(listOf("old gone", "made", "new listed", "returned"), events.toList())
    }

    // Android can keep the network when a VPN is replaced; the interface under it is another one.
    @Test
    fun aReplacementIsListedWithItsOwnInterface() {
        takeAndList(Owner.PROFILE, VpnTurn.turns(), "tun0")
        val listedNew = AtomicBoolean()
        val slowAndroid = thread {
            Thread.sleep(300)
            listedNew.set(true)
            listed = setOf("network" to "tun1")
        }
        VpnTurn.take(context, Owner.PROFILE, VpnTurn.turns()) { "tunnel" }
        assertTrue(listedNew.get())
        slowAndroid.join()
    }

    // A profile can wait seconds for its gateway's name. The node started meanwhile keeps the VPN.
    @Test
    fun aStartIsRefusedWhenTheOtherOneHadATurnSince() {
        val profileAsked = VpnTurn.turns()
        assertEquals("node", takeAndList(Owner.NODE, VpnTurn.turns(), "node"))
        assertNull(takeAndList(Owner.PROFILE, profileAsked, "profile"))
        assertTrue(VpnTurn.isOf(Owner.NODE))

        assertEquals("profile", takeAndList(Owner.PROFILE, VpnTurn.turns(), "profile"))
        assertFalse(VpnTurn.isOf(Owner.NODE))
        // The kill switch's own interface in between is no reason to refuse the tunnel.
        val retryAsked = VpnTurn.turns()
        takeAndList(Owner.PROFILE, retryAsked, "blocking")
        assertEquals("tunnel", takeAndList(Owner.PROFILE, retryAsked, "tunnel"))
    }

    // The node ends the profile when it takes over. A profile started while the node waits for Android is a newer one.
    @Test
    fun theOtherOneIsEndedBeforeTheWaitAndNotAfterARefusal() {
        takeAndList(Owner.PROFILE, VpnTurn.turns(), "profile")
        val ended = AtomicBoolean()
        VpnTurn.ownVpns = {
            if (VpnTurn.isOf(Owner.NODE)) {
                assertTrue(ended.get())
                setOf("network" to "tun0")
            } else {
                emptySet()
            }
        }
        VpnTurn.take(context, Owner.NODE, VpnTurn.turns(), { ended.set(true) }) { "node" }
        assertTrue(ended.get())

        val asked = VpnTurn.turns()
        VpnTurn.ownVpns = { listed }
        takeAndList(Owner.PROFILE, asked, "profile again")
        VpnTurn.take(context, Owner.NODE, asked, { throw AssertionError("ended the newer profile") }) { "node" }
    }

    @Test
    fun aRefusedInterfaceIsNoTurn() {
        takeAndList(Owner.NODE, VpnTurn.turns(), "node")
        val turns = VpnTurn.turns()
        assertNull(VpnTurn.take(context, Owner.PROFILE, turns) { null })
        assertEquals(turns, VpnTurn.turns())
        assertTrue(VpnTurn.isOf(Owner.NODE))
    }
}
