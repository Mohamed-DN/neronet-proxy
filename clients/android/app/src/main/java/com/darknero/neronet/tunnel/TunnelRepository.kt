package com.darknero.neronet.tunnel

import com.darknero.neronet.NeroNetProfile
import com.wireguard.config.Config
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * Owns the tunnel state. Events go through [TunnelStateMachine]; the effects it asks for (start or stop a
 * tunnel) run one at a time on [scope], and the engine's answers come back as events.
 */
class TunnelRepository(
    private val engine: TunnelEngine,
    private val profileLookup: (String) -> NeroNetProfile?,
    private val clock: Clock,
    private val scope: CoroutineScope,
    /** True when the profile's kill switch is on right now (the setting, or its default for full-tunnel profiles). */
    private val killSwitchFor: (String) -> Boolean = { false },
    /** The configuration to bring up for a profile: its own, plus the per-app rules kept on the device. */
    private val configFor: (String, NeroNetProfile) -> Config = { _, profile -> profile.config },
) {
    private val lock = Any()
    private val machine = MutableStateFlow(MachineState())
    val state: StateFlow<MachineState> = machine.asStateFlow()

    /** An effect and its place in the order they were asked for. */
    private class Queued(val number: Int, val effect: TunnelEffect)

    private val effects = Channel<Queued>(Channel.UNLIMITED)
    private var ticker: Job? = null

    /** Effects sent and not finished; under [lock], with the state they belong to. */
    private var pending = 0

    private var lastNumber = 0

    /** The number of the last stop; under [lock], like [current]. */
    private var lastStop = 0

    /** What runs now. */
    private var current: Queued? = null

    /** The profile whose interface was made to block traffic; only the effects touch it. */
    private var blockingFor: String? = null

    init {
        engine.setListener { profileId, up ->
            val now = clock.elapsedMs()
            if (!up || !startAbandoned()) dispatch(
                if (up) TunnelEvent.BackendUp(profileId, now) else TunnelEvent.BackendDown(profileId, now, killSwitchFor(profileId)),
            )
        }
        scope.launch {
            for (queued in effects) {
                synchronized(lock) { current = queued }
                run(queued.effect)
                showWhatRuns()
            }
        }
    }

    fun connect(profileId: String) = dispatch(TunnelEvent.UserConnect(profileId, clock.elapsedMs()))

    fun disconnect() = dispatch(TunnelEvent.UserDisconnect(clock.elapsedMs(), engine.running()))

    fun cancel() = dispatch(TunnelEvent.UserCancel(clock.elapsedMs()))

    fun dismissError() = dispatch(TunnelEvent.UserDismissError)

    fun permissionDenied(profileId: String?) = dispatch(TunnelEvent.PermissionDenied(profileId))

    fun alwaysOnStarted(profileId: String?) = dispatch(TunnelEvent.AlwaysOnStarted(profileId, clock.elapsedMs()))

    /** Traffic of the connected profile; null when nothing is connected or the backend cannot say. */
    suspend fun stats(): TunnelStats? {
        val connected = machine.value.phase as? TunnelPhase.Connected ?: return null
        return try {
            engine.stats(connected.profileId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
    }

    /** Wall-clock time at which the current Connected phase began, or null when not connected. */
    fun connectedWallSinceMs(): Long? {
        val connected = machine.value.phase as? TunnelPhase.Connected ?: return null
        return clock.wallMs() - (clock.elapsedMs() - connected.sinceMs)
    }

    /** The phase must not say "off" of a tunnel that is up. With more to do, a stop for one, it is too early to tell. */
    private fun showWhatRuns() {
        val running = engine.running()
        val idle = synchronized(lock) { --pending == 0 }
        if (idle && running != null) {
            dispatch(TunnelEvent.EngineRuns(running, blockingFor == running, clock.elapsedMs()), onlyWhenIdle = true)
        }
    }

    private fun dispatch(event: TunnelEvent, onlyWhenIdle: Boolean = false) {
        synchronized(lock) {
            if (onlyWhenIdle && pending > 0) return
            val next = TunnelStateMachine.reduce(machine.value, event)
            machine.value = next.state
            if (next.effect != TunnelEffect.None) {
                pending++
                val queued = Queued(++lastNumber, next.effect)
                if (next.effect is TunnelEffect.StopTunnel) lastStop = queued.number
                effects.trySend(queued)
            }
        }
        if (TunnelStateMachine.needsTicks(machine.value.phase)) startTicker()
    }

    /** One ticker at a time, running only while a phase waits for the engine. */
    private fun startTicker() {
        if (ticker?.isActive == true) return
        ticker = scope.launch {
            while (TunnelStateMachine.needsTicks(machine.value.phase)) {
                delay(TunnelTimings.TICK_MS)
                dispatch(TunnelEvent.Tick(clock.elapsedMs()))
            }
        }
    }

    /**
     * True for a start, the kill switch's own included, that was turned off, or given up as too slow, after it was asked
     * for. What becomes of it does not turn the tunnel on again, and is no answer to a newer start of the same profile,
     * which waits behind it.
     */
    private fun startAbandoned(): Boolean = synchronized(lock) {
        current?.let { it.effect !is TunnelEffect.StopTunnel && it.number < lastStop } ?: false
    }

    private suspend fun run(effect: TunnelEffect) {
        // Its stop is already in the queue: started now it could take over from the node, only to go down again.
        if (startAbandoned()) return
        when (effect) {
            TunnelEffect.None -> Unit
            is TunnelEffect.StartTunnel -> {
                val profile = profileLookup(effect.profileId)
                if (profile == null) {
                    dispatch(TunnelEvent.BackendFailed(effect.profileId, TunnelError.PROFILE_MISSING, starting = true))
                    return
                }
                try {
                    engine.up(effect.profileId, configFor(effect.profileId, profile))
                    blockingFor = null
                    if (!startAbandoned()) dispatch(TunnelEvent.BackendUp(effect.profileId, clock.elapsedMs()))
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (!startAbandoned()) dispatch(TunnelEvent.BackendFailed(effect.profileId, tunnelErrorOf(e), starting = true))
                }
            }
            is TunnelEffect.BlockTraffic -> {
                val profile = profileLookup(effect.profileId)
                if (profile == null) {
                    blockFailed(effect.profileId)
                    return
                }
                try {
                    engine.block(effect.profileId, TunnelConfigs.blocking(configFor(effect.profileId, profile)))
                    blockingFor = effect.profileId
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    blockFailed(effect.profileId)
                }
            }
            is TunnelEffect.RetryTunnel -> {
                val profile = profileLookup(effect.profileId)
                if (profile == null) {
                    blockFailed(effect.profileId)
                    return
                }
                try {
                    engine.up(effect.profileId, configFor(effect.profileId, profile))
                    blockingFor = null
                    dispatch(TunnelEvent.TunnelRestored(effect.profileId, clock.elapsedMs()))
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // The engine puts the blocking interface back when a start fails. If that failed too, nothing is held.
                    if (engine.running() == null) {
                        dispatch(TunnelEvent.BlockFailed(effect.profileId))
                    } else {
                        dispatch(TunnelEvent.RetryFailed(effect.profileId, clock.elapsedMs()))
                    }
                }
            }
            is TunnelEffect.StopTunnel -> {
                try {
                    if (!effect.onlyThis) engine.running()?.takeIf { it != effect.profileId }?.let { engine.down(it) }
                    engine.down(effect.profileId)
                    dispatch(TunnelEvent.BackendDown(effect.profileId, clock.elapsedMs()))
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    dispatch(TunnelEvent.BackendFailed(effect.profileId, tunnelErrorOf(e)))
                }
            }
        }
    }

    /** The error that follows says that nothing is up, so nothing may be. */
    private suspend fun blockFailed(profileId: String) {
        dispatch(TunnelEvent.BlockFailed(profileId))
        try {
            engine.running()?.let { engine.down(it) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // It is still up then, and the phase will say so.
        }
    }
}
