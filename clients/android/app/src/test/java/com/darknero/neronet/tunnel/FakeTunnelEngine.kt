package com.darknero.neronet.tunnel

import com.wireguard.config.Config
import kotlinx.coroutines.delay

/** Stands in for GoBackend: records calls, and emits listener events the way the backend does. */
class FakeTunnelEngine : TunnelEngine {
    val ups = mutableListOf<String>()
    val upConfigs = mutableListOf<Config>()
    val blocks = mutableListOf<String>()
    val blockConfigs = mutableListOf<Config>()
    val downs = mutableListOf<String>()
    var upDelayMs = 0L
    var upFailure: Throwable? = null

    /** How many of the next [up] calls fail with a plain exception. */
    var upFailures = 0
    var blockDelayMs = 0L
    var blockFailure: Throwable? = null
    var statsResult: TunnelStats? = null
    var up: String? = null

    private var listener: ((String, Boolean) -> Unit)? = null

    override fun setListener(listener: (profileId: String, up: Boolean) -> Unit) {
        this.listener = listener
    }

    override suspend fun up(profileId: String, config: Config) {
        delay(upDelayMs)
        upFailure?.let {
            upFailure = null
            throw it
        }
        if (upFailures > 0) {
            upFailures--
            throw IllegalStateException("start refused")
        }
        ups += profileId
        upConfigs += config
        val replaced = up
        up = profileId
        // As the real engine does, also when it is the same profile's blocking interface.
        if (replaced != null) emit(replaced, false)
        emit(profileId, true)
    }

    override suspend fun block(profileId: String, config: Config) {
        delay(blockDelayMs)
        blockFailure?.let {
            blockFailure = null
            throw it
        }
        blocks += profileId
        blockConfigs += config
        up = profileId
        // The real backend reports the replaced interface going down and the blocking one coming up.
        emit(profileId, false)
        emit(profileId, true)
    }

    override suspend fun down(profileId: String) {
        downs += profileId
        if (up == profileId) up = null
        emit(profileId, false)
    }

    override fun running(): String? = up

    override suspend fun stats(profileId: String): TunnelStats? = statsResult

    /** The tunnel goes down without having been asked to. */
    fun drop(profileId: String) {
        up = null
        emit(profileId, false)
    }

    fun emit(profileId: String, up: Boolean) {
        listener?.invoke(profileId, up)
    }
}
