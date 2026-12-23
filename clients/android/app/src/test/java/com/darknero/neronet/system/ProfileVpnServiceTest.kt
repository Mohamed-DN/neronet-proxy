package com.darknero.neronet.system

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ProfileVpnServiceTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val system = Robolectric.buildService(ProfileVpnService::class.java)

    private fun start() = runBlocking { withTimeout(200) { ProfileVpnService.start(context) } }

    @After
    fun end() {
        system.destroy()
    }

    // The system keeps a stopped service while it is bound to it: the next start reaches the same one, without onCreate.
    @Test
    fun aStartRightAfterAStopFindsTheServiceThatIsStillThere() {
        system.create().startCommand(0, 1)
        assertSame(system.get(), start())
        ProfileVpnService.stop()
        assertThrows(TimeoutCancellationException::class.java) { start() }
        system.startCommand(0, 2)
        assertSame(system.get(), start())
    }

    @Test
    fun onlyTheEndOfARunningServiceIsTold() {
        var gone = 0
        ProfileVpnService.onGone = { gone++ }
        try {
            system.create().startCommand(0, 1)
            system.destroy()
            assertEquals(1, gone)
            val next = Robolectric.buildService(ProfileVpnService::class.java).create()
            ProfileVpnService.stop()
            next.destroy()
            assertEquals(1, gone)
        } finally {
            ProfileVpnService.onGone = null
        }
    }
}
