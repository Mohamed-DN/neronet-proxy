package com.darknero.neronet

import com.darknero.neronet.node.FakeNodeEngine
import com.darknero.neronet.node.NodeEngine
import com.darknero.neronet.tunnel.FakeTunnelEngine
import com.darknero.neronet.tunnel.TunnelEngine

/** Application used by every Robolectric test: the engines are fakes, so no native code loads. */
class TestNeroNetApplication : NeroNetApplication() {
    val fakeEngine = FakeTunnelEngine()
    val fakeNode = FakeNodeEngine()

    override fun createEngine(): TunnelEngine = fakeEngine

    override fun createNodeEngine(url: String): NodeEngine = fakeNode
}
