// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.KeyguardManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import java.io.FileDescriptor
import java.io.PrintWriter
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.*
import org.webrtc.PeerConnection
import org.webrtc.audio.JavaAudioDeviceModule.AudioTrackStateCallback

internal const val INITIAL_CONNECTION_STATUS = "Paste or scan an Internet or LAN invite to listen."

internal data class ListeningState(
    val active: Boolean = false,
    val status: String = INITIAL_CONNECTION_STATUS,
    val receiver: String = "",
    val role: Role? = null,
    val talkgroups: List<String> = emptyList(),
    val opusSamples: Long = 0,
    val muted: Boolean = false,
    val settled: Boolean = false,
    val reconnecting: Boolean = false,
    val detail: ReceiverData = ReceiverData(),
    val choice: ReceiveChoice = ReceiveChoice(),
    val bandwidth: Bandwidth = Bandwidth.LOW,
    val volume: Float = 1f,
    val actionBusy: Boolean = false,
    val actionStatus: String = "",
    val actionError: Boolean = false,
    val audibleCallIds: Set<String> = emptySet(),
    val playing: Boolean = false,
    val inviteRoutes: InviteRoutes? = null,
)

class ListeningService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mailbox = LanMailbox()
    private val internet by lazy { InternetMailbox() }
    private val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val audio by lazy { getSystemService(AudioManager::class.java) }
    private val focusRequest by lazy {
        AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(attributes)
            .setAcceptsDelayedFocusGain(true).setWillPauseWhenDucked(true).setOnAudioFocusChangeListener(::focusChanged).build()
    }
    private val notifications by lazy { getSystemService(NotificationManager::class.java) }
    private val wakeLock by lazy {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:listen")
            .apply { setReferenceCounted(false) }
    }
    private lateinit var media: MediaSession
    private var job: Job? = null
    private var peer: RtcPeer? = null
    private var remote: RemoteSession? = null
    private var actionJob: Job? = null
    private var choice = ReceiveChoice()
    private var bandwidth = Bandwidth.LOW
    private var volume = 1f
    private var audioAuthorized = false
    private var audioNegotiated = false
    private var focused = false
    private var focusRequested = false
    private var focusRetry: Job? = null
    private var foreground = false
    private var wantsPlayback = false
    private var outputEnabled = false
    private var outputTrackActive = false
    private var outputSession = 0
    private var calls = emptyList<CallLabel>()
    private var lastMediaState: MediaCard? = null
    private val keyguard by lazy { getSystemService(KeyguardManager::class.java) }
    private val power by lazy { getSystemService(PowerManager::class.java) }

    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) requestPlayback(false)
            else if (foreground) updateMedia()
        }
    }

    override fun onCreate() {
        super.onCreate()
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Receiver playback", NotificationManager.IMPORTANCE_LOW))
        media = MediaSession(this, "DSDWeb Remote").apply {
            setSessionActivity(activityIntent())
            setPlaybackToLocal(attributes)
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() = requestPlayback(true)
                override fun onPause() = requestPlayback(false)
                override fun onStop() = disconnect()
            })
        }
        val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY).apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(noisy, filter, RECEIVER_NOT_EXPORTED)
        else registerReceiver(noisy, filter)
    }

    internal inner class ControlsBinder : android.os.Binder() {
        fun bandwidth(value: Bandwidth) = setBandwidth(value)
        fun volume(value: Float) = setVolume(value)
        fun receive(value: ReceiveChoice) = chooseAudio(value)
        fun history(more: Boolean) = loadHistory(more)
        fun receiver(id: String) = switchReceiver(id)
        fun control(command: String, value: Long? = null) = sendControl(command, value)
        fun mode(target: ReceiverTarget, mode: String) = configureDecoder(target, "session.set_mode", mode = mode)
        fun simultaneous(target: ReceiverTarget, enabled: Boolean) = configureDecoder(target, "session.set_simultaneous", enabled = enabled)
        fun lock(action: String) = changeLock(action)
        suspend fun issueInvite(options: GuestInviteOptions): IssuedGuestInvite {
            val active = remote ?: throw RemoteFailure(Failure.NETWORK, "The receiver is no longer connected.")
            if (stateValue.value.inviteRoutes == null) throw RemoteFailure(Failure.REFUSED, "This device cannot issue receiver invites.")
            val result = active.request("request") { put("command", "receiver.issue_invite"); put("params", options.fields()) }
            if (remote != active || stateValue.value.inviteRoutes == null) throw RemoteFailure(Failure.REFUSED, "Owner access has changed.")
            return readIssuedInvite(result.obj("result"), connectedHostKey)
        }
    }

    override fun onBind(intent: Intent?): IBinder = ControlsBinder()

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            DISCONNECT -> disconnect()
            MUTE -> if (job?.isActive == true) requestPlayback(!wantsPlayback) else stopSelf(startId)
            CONNECT -> if (job?.isActive != true) {
                wantsPlayback = true
                choice = ReceiveChoice()
                bandwidth = Bandwidth.LOW
                volume = 1f
                try {
                    val notification = notification()
                    if (Build.VERSION.SDK_INT >= 29) {
                        startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
                    } else startForeground(NOTIFICATION, notification)
                    foreground = true
                    media.isActive = true
                    lastMediaState = null
                    update(ListeningState(active = true, status = "Opening receiver access…"))
                    val invite = intent.getStringExtra(INVITE).orEmpty()
                    val origin = intent.getStringExtra(ORIGIN).orEmpty()
                    val receiverScope = intent.getStringExtra(RECEIVER_SCOPE)
                    intent.removeExtra(INVITE)
                    val savedMode = if (intent.getBooleanExtra(INTERNET, false)) ConnectionMode.INTERNET else ConnectionMode.LAN
                    val previous = job
                    job = scope.launch(start = CoroutineStart.LAZY) {
                        previous?.join()
                        coroutineScope {
                            val keepAwake = launch {
                                while (isActive) {
                                    wakeLock.acquire(WAKE_LOCK_MS)
                                    delay(WAKE_LOCK_MS / 2)
                                }
                            }
                            try { runSession(invite, origin, savedMode, receiverScope) } finally { keepAwake.cancel() }
                        }
                    }
                    job?.start()
                } catch (_: IllegalStateException) {
                    finish("Open DSDWeb Remote and start listening from the app.")
                } catch (_: SecurityException) {
                    finish("Android denied background playback.")
                }
            }
            else -> stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    private suspend fun runSession(input: String, origin: String, savedMode: ConnectionMode, receiverScope: String?) {
        var factory: org.webrtc.PeerConnectionFactory? = null
        try {
            val store = secure { AccessStore(this@ListeningService) }
            val mode = if (input.isNotBlank()) inviteMode(input) else if (receiverScope != null) ConnectionMode.RECEIVER else savedMode
            val target = when (mode) {
                ConnectionMode.LAN -> lanTarget(store, input, origin)
                ConnectionMode.INTERNET -> internetTarget(store, input)
                ConnectionMode.RECEIVER -> receiverTarget(store, input, receiverScope)
            }
            val session = ++outputSession
            factory = rtcFactory(applicationContext, attributes, object : AudioTrackStateCallback {
                override fun onWebRtcAudioTrackStart() = outputTrack(true)
                override fun onWebRtcAudioTrackStop() = outputTrack(false)

                private fun outputTrack(active: Boolean) {
                    scope.launch {
                        if (session != outputSession) return@launch
                        outputTrackActive = active
                        updateMedia()
                    }
                }
            })
            val expiry = target.expires?.let { it - System.currentTimeMillis() }
            if (expiry == null) connect(target, factory)
            else {
                val ended = expiry > 0 && withTimeoutOrNull(expiry) { connect(target, factory); true } == true
                if (!ended) {
                    withContext(NonCancellable) { target.revoke() }
                    throw RemoteFailure(Failure.REVOKED, "Saved receiver access has expired.")
                }
            }
        } catch (failure: RemoteFailure) {
            finish(failure.message.orEmpty())
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            finish("Could not start or maintain native playback.")
        } catch (_: UnsatisfiedLinkError) {
            finish("Native WebRTC is unavailable on this device.")
        } finally {
            factory?.dispose()
        }
    }

    private class PlaybackRoute(val label: String, val exchange: suspend (String) -> String,
        val iceServers: suspend () -> List<PeerConnection.IceServer> = { emptyList() }, val lanTimeout: Long? = null,
        val afterHostedIceFailure: Boolean = false, val relay: (suspend () -> Relay?)? = null)

    private class PlaybackTarget(val hostKey: String, val label: String, val identity: DeviceIdentity,
        val routes: List<PlaybackRoute>, val revoke: suspend () -> Unit, val admit: (suspend () -> Unit)? = null,
        val expires: Long? = null, val release: suspend () -> Unit = {})

    private suspend fun receiverTarget(store: AccessStore, input: String, savedScope: String?): PlaybackTarget {
        val invite = if (input.isNotBlank()) withContext(Dispatchers.Default) { parseReceiverInvite(input) }
            else savedScope?.let { secure { store.loadReceiver(it) } }
            ?: throw RemoteFailure(Failure.INVITE, "This saved receiver is no longer available.")
        val scope = savedReceiverScope(invite)
        val known = if (input.isBlank()) true else secure { store.loadReceiver(scope) } != null
        val identity = secure { store.receiverIdentity(scope, create = !known) }
        val hosted = invite.mailbox?.let { ReceiverMailbox(internet, invite) }
        var admitted = known
        val routes = buildList {
            invite.lan?.let { receiver ->
                add(PlaybackRoute("Local network (LAN)", exchange = { offer ->
                    mailbox.exchange(receiver, pairOffer(offer, invite.host, if (admitted) null else invite.id, identity))
                }, lanTimeout = if (hosted != null) 6_000L else null))
            }
            if (hosted != null) {
                add(PlaybackRoute("Internet", exchange = { hosted.exchange(it, identity, relay = false) }, iceServers = { internetIceServers(null) }))
                add(PlaybackRoute("Internet relay", exchange = { hosted.exchange(it, identity, relay = true) },
                    afterHostedIceFailure = true, relay = hosted::relay))
            }
        }
        return PlaybackTarget(invite.host, invite.label, identity, routes, revoke = { secure { store.clearReceiver(scope) } },
            admit = if (known) null else suspend { secure { store.saveReceiver(invite) }; admitted = true },
            expires = invite.expires, release = { hosted?.release() })
    }

    private suspend fun lanTarget(store: AccessStore, input: String, origin: String): PlaybackTarget {
        val invite = if (input.isBlank()) null else parseInvite(input, origin)
        val receiver = invite?.receiver ?: secure { store.load() }
            ?: throw RemoteFailure(Failure.INVITE, "There is no saved LAN receiver. Paste or scan a LAN invite first.")
        val identity = secure { store.identity() }
        var inviteId = invite?.id
        return PlaybackTarget(receiver.hostKey, receiver.label, identity,
            listOf(PlaybackRoute("Local network (LAN)", exchange = { offer -> mailbox.exchange(receiver, pairOffer(offer, receiver.hostKey, inviteId, identity)) })),
            revoke = { secure { store.clear() } }, admit = if (invite == null) null else suspend {
                secure { store.save(receiver) }
                inviteId = null
            })
    }

    private suspend fun internetTarget(store: AccessStore, input: String): PlaybackTarget {
        val project = internet.project
        val pending = if (input.isBlank()) secure { store.loadInternet(project) }
        else {
            val invite = parseInternetInvite(input)
            secure { store.prepareInternet(project, invite) }
        }
        val access = pending ?: throw RemoteFailure(Failure.INVITE, "There is no saved Internet receiver. Paste or scan an Internet invite first.")
        val identity = secure { store.identity(access.scope) }
        val joined = if (access.pendingToken == null) access else {
            update(stateValue.value.copy(status = "Claiming Internet invite…"))
            val grant = try { internet.claim(access, identity) } catch (error: RemoteFailure) {
                if (error.reason == Failure.REFUSED) secure { store.rejectInternetClaim(project, access) }
                throw error
            }
            secure { store.saveInternet(project, grant) }
            grant
        }
        return PlaybackTarget(joined.hostKey, joined.label, identity,
            listOf(PlaybackRoute("Internet", exchange = { offer -> internet.exchange(joined, offer, identity) },
                iceServers = { internetIceServers(internet.relay(joined)) })),
            revoke = { secure { store.clearInternetSelection(project) } },
            expires = joined.expires)
    }

    private suspend fun connect(target: PlaybackTarget, factory: org.webrtc.PeerConnectionFactory) {
        var admit = target.admit
        var failures = 0
        while (true) {
            try {
                var lastRouteError: RemoteFailure? = null
                var hostedIceFailure = false
                for (route in target.routes) {
                    if (route.afterHostedIceFailure && !hostedIceFailure) continue
                    val relay = route.relay?.invoke()
                    if (route.afterHostedIceFailure && relay == null) continue
                    update(ListeningState(active = true, status = "Connecting over ${route.label}…", receiver = target.label, reconnecting = failures > 0,
                        muted = !wantsPlayback, choice = choice, bandwidth = bandwidth, volume = volume))
                    val iceServers = if (relay == null) route.iceServers() else internetIceServers(relay)
                    RtcPeer(factory, iceServers).use { connection ->
                        peer = connection
                        val offer = connection.offer()
                        var openingPeer = false
                        val answer = try {
                            val next = if (route.lanTimeout == null) route.exchange(offer) else
                                withTimeoutOrNull(route.lanTimeout) { route.exchange(offer) }
                                    ?: throw RemoteFailure(Failure.NETWORK, "The local bridge did not answer in time.")
                            openingPeer = true
                            update(stateValue.value.copy(status = "Opening the ${route.label} WebRTC route…"))
                            connection.complete(next, if (target.routes.size > 1) 8_000L else 20_000L)
                            next
                        } catch (error: RemoteFailure) {
                            if (error.reason != Failure.NETWORK && error.reason != Failure.NO_ROUTE) throw error
                            lastRouteError = error
                            hostedIceFailure = openingPeer && route.relay == null && iceServers.isNotEmpty()
                            return@use
                        }
                        listen(connection, target, offer, answer) {
                            admit?.invoke()
                            admit = null
                            failures = 0
                        }
                    }
                    peer = null
                }
                throw lastRouteError ?: RemoteFailure(Failure.NETWORK, "No receiver route is available.")
            } catch (failure: RemoteFailure) {
                Log.d("DSDWebRemote", "Session ended: ${failure.reason}; ${failure.cause?.javaClass?.simpleName.orEmpty()}")
                peer = null
                remote = null
                actionJob?.cancel()
                resetOutput()
                if (failure.reason == Failure.REVOKED) withContext(NonCancellable) { target.revoke() }
                if (!failure.retryable || admit != null || failures >= RETRY_DELAYS.size) throw failure
                update(ListeningState(active = true, status = "${failure.message} Reconnecting…", receiver = target.label, reconnecting = true,
                    muted = !wantsPlayback, choice = choice, bandwidth = bandwidth, volume = volume))
                val backoff = RETRY_DELAYS[failures++]
                delay(if (failure.reason == Failure.BUSY) maxOf(backoff, 8_000) else backoff)
            } finally {
                peer = null
                remote = null
                actionJob?.cancel()
                inviteProbe?.cancel()
                target.release()
            }
        }
    }

    private suspend fun listen(connection: RtcPeer, target: PlaybackTarget, offer: String, answer: String, admit: suspend () -> Unit) {
        update(stateValue.value.copy(status = "Verifying receiver access…"))
        connectedHostKey = target.hostKey
        var watchedControls: ReceiverTarget? = null
        val session = RemoteSession(connection, object : SessionListener {
            override suspend fun admitted(role: Role) {
                admit()
                roleChanged(role)
                target.release()
            }

            override fun roleChanged(role: Role) {
                val current = stateValue.value
                audioAuthorized = role.hasAudio
                calls = emptyList()
                syncPlayout()
                val samples = if (role.hasAudio) current.opusSamples else 0L
                val status = when {
                    !role.hasAudio -> "Connected. This role cannot listen."
                    bandwidth == Bandwidth.TEXT -> "Connected in text-only mode."
                    samples > 0 -> "Receiving Opus audio"
                    else -> "Waiting for Opus audio…"
                }
                val detail = if (current.role == null) current.detail else ReceiverData(
                    target = current.detail.target, receivers = current.detail.receivers)
                if (current.role != null) actionJob?.cancel()
                update(current.copy(status = status, role = role, talkgroups = emptyList(), audibleCallIds = emptySet(), opusSamples = samples, settled = true, reconnecting = false,
                    detail = detail, actionBusy = false, actionStatus = "", inviteRoutes = null))
                probeInviteIssuer(role)
            }

            override fun audible(calls: List<CallLabel>) {
                if (bandwidth == Bandwidth.TEXT) return
                if (this@ListeningService.calls == calls) return
                this@ListeningService.calls = calls
                update(stateValue.value.copy(talkgroups = calls.map { it.group }.distinct(), audibleCallIds = calls.mapNotNull { it.callId }.toSet()))
            }

            override fun opusSamples(samples: Long) {
                if (bandwidth == Bandwidth.TEXT || samples <= 0 || samples == stateValue.value.opusSamples) return
                val firstAudio = stateValue.value.opusSamples == 0L
                val next = stateValue.value.copy(opusSamples = samples, status = "Receiving Opus audio")
                if (firstAudio) update(next) else stateValue.value = next
            }

            override fun negotiated(receivingAudio: Boolean) {
                audioNegotiated = receivingAudio
                if (!receivingAudio) {
                    calls = emptyList()
                    val current = stateValue.value
                    if (current.role?.hasAudio == true) stateValue.value = current.copy(
                        opusSamples = 0, talkgroups = emptyList(), audibleCallIds = emptySet(), status = if (bandwidth == Bandwidth.TEXT)
                            "Connected in text-only mode." else "Waiting for Opus audio…")
                }
                else peer?.setVolume(volume)
                syncPlayout()
                updateMedia()
            }

            override fun frame(frame: JsonObject, role: Role) {
                val current = stateValue.value
                val detail = current.detail.update(frame, role, bandwidth)
                if (detail != current.detail) {
                    val changedTarget = current.detail.controlTarget != null && current.detail.controlTarget != detail.controlTarget
                    stateValue.value = current.copy(detail = detail, actionStatus = if (changedTarget) "" else current.actionStatus)
                }
                val selected = detail.controlTarget
                val liveSession = remote
                if (frame.label("type") == "health" && liveSession != null && selected != null && selected != watchedControls &&
                    role.permissions.any { it.startsWith("control.") }) {
                    watchedControls = selected
                    scope.launch {
                        // Old hosts reply unknown_command. Keep their original health and control behavior.
                        try { liveSession.request("request") { put("command", "receiver.watch_controls"); put("target", selected.json()) } }
                        catch (_: RemoteFailure) { }
                    }
                }
            }

            override fun spectrum(frame: ByteArray) {
                val current = stateValue.value
                if (bandwidth != Bandwidth.FULL || current.role?.allows("live.spectrum") != true) return
                val plot = parsePlot(frame, current.detail.target) ?: return
                if ((current.detail.plots[plot.kind]?.seq ?: -1) >= plot.seq) return
                stateValue.value = current.copy(detail = current.detail.copy(plots = current.detail.plots + (plot.kind to plot)))
            }
        })
        remote = session
        session.authenticate(target.hostKey, target.identity, offer, answer, bandwidth, choice)
        session.listen(answer)
    }

    private var connectedHostKey = ""
    private var inviteProbe: Job? = null

    private fun probeInviteIssuer(role: Role) {
        inviteProbe?.cancel()
        val active = remote ?: return
        // The visible role string can only suppress a probe. Only the authenticated host reply enables issuance.
        if (role.name != "Owner" || !role.allows("members.manage")) return
        inviteProbe = scope.launch {
            try {
                val result = active.request("request") { put("command", "receiver.invite_options") }
                val routes = result.obj("result")?.let(::readInviteRoutes)
                if (remote == active && stateValue.value.role == role) stateValue.value = stateValue.value.copy(inviteRoutes = routes)
            } catch (_: RemoteFailure) { /* Older hosts or non-owners do not surface the action. */ }
        }
    }

    private fun setBandwidth(value: Bandwidth) {
        val current = stateValue.value
        val session = remote ?: return
        if (value == bandwidth || current.role == null || (value == Bandwidth.AUDIO && !current.role.hasAudio) ||
            (value == Bandwidth.TEXT && !current.role.live)) return
        try { session.bandwidth(value) }
        catch (_: RemoteFailure) { return }
        bandwidth = value
        val textTransition = value == Bandwidth.TEXT || current.bandwidth == Bandwidth.TEXT
        val clearCalls = textTransition || value == Bandwidth.AUDIO || current.bandwidth == Bandwidth.AUDIO
        if (clearCalls) calls = emptyList()
        syncPlayout()
        val status = when {
            value == Bandwidth.TEXT -> "Connected in text-only mode."
            textTransition && current.role.hasAudio -> "Waiting for Opus audio…"
            else -> current.status
        }
        update(current.copy(bandwidth = value, status = status, opusSamples = if (textTransition) 0 else current.opusSamples,
            talkgroups = if (clearCalls) emptyList() else current.talkgroups,
            detail = current.detail.copy(plots = emptyMap(), system = null, liveCalls = emptyList(), names = emptyMap(),
                history = emptyList(), before = null, historyLoaded = false)))
    }

    private fun setVolume(value: Float) {
        if (!value.isFinite() || stateValue.value.role?.hasAudio != true) return
        volume = value.coerceIn(0f, 1f)
        if (audioNegotiated) peer?.setVolume(volume)
        stateValue.value = stateValue.value.copy(volume = volume)
    }

    private fun chooseAudio(value: ReceiveChoice) {
        if (stateValue.value.role?.hasAudio != true || value.ids?.let { it.size > 256 || it.any { id -> id !in 0..0xffffff } } == true) return
        action { session ->
            val result = session.request("receive_preferences") { value.fields().forEach { (name, field) -> put(name, field) } }
            if (remote != session) return@action
            choice = value
            val current = stateValue.value
            val effective = result.obj("result")?.let(::readChoice) ?: current.detail.effective
            stateValue.value = current.copy(choice = choice, detail = current.detail.copy(effective = effective))
        }
    }

    private fun loadHistory(more: Boolean) {
        val current = stateValue.value
        if (current.role?.allows("history.events") != true || bandwidth == Bandwidth.AUDIO || (more && current.detail.before == null)) return
        action { session ->
            val result = session.request("history") {
                put("kind", "events"); put("limit", 30)
                if (more) put("before", current.detail.before)
            }
            val refreshed = stateValue.value
            if (remote == session && refreshed.detail.controlTarget == current.detail.controlTarget &&
                refreshed.detail.receiveRevision == current.detail.receiveRevision && refreshed.bandwidth == current.bandwidth &&
                refreshed.role?.allows("history.events") == true &&
                result.label("type") == "history_page" && result.label("kind") == "events") {
                val previous = if (more) refreshed.detail.history else emptyList()
                stateValue.value = refreshed.copy(detail = refreshed.detail.copy(history = (previous + readHistory(result)).takeLast(180),
                    before = result.number("next"), historyLoaded = true))
            }
        }
    }

    private fun switchReceiver(id: String) {
        val current = stateValue.value
        if (current.role?.allows("control.session") != true || current.detail.receivers.none { it.id == id }) return
        action { session -> session.request("receiver") { put("receiver", id); put("receivePreferences", choice.fields()) } }
    }

    private fun changeLock(lockAction: String) {
        val current = stateValue.value
        if (!hasReceiverControls(current) || lockAction !in setOf("request", "release", "takeover") ||
            (lockAction == "takeover" && current.role?.allows("members.manage") != true)) return
        val target = current.detail.controlTarget ?: return
        action { session -> session.request("lock") { put("action", lockAction); put("target", target.json()) } }
    }

    private fun sendControl(command: String, value: Long?) {
        val current = stateValue.value
        val target = current.detail.controlTarget ?: return
        val health = current.detail.health ?: return
        if ((health.busy && !(command == "quit" && health.recovery == "retrying")) ||
            (current.detail.lockHolder != null && !current.detail.lockIsMine)) return
        val allowed = when (command) {
            "rtl_set_freq" -> canTune(current) && value != null && value in 1..MAX_RECEIVER_HZ
            "trunk_set" -> canTrunk(current) && value in setOf(0L, 1L)
            "tg_hold_set" -> canTrunk(current) && value != null && value in 0L..0xffffffL
            "session.start" -> canManageSession(current) && health.armed && !health.up
            "quit" -> canManageSession(current) && (health.up || health.recovery == "retrying")
            else -> false
        }
        if (!allowed) return
        action { session ->
            session.request("request") {
                put("command", command); put("target", target.json())
                if (value != null) putJsonObject("params") { put("value", value) }
            }
            val refreshed = stateValue.value
            if (remote == session && refreshed.detail.controlTarget == target) {
                val detail = if (command == "tg_hold_set") refreshed.detail.copy(heldTalkgroup = value?.takeIf { it > 0 }) else refreshed.detail
                val status = when (command) {
                    "rtl_set_freq" -> "Tune request accepted."
                    "trunk_set" -> "Trunk following request accepted."
                    "tg_hold_set" -> if (value == 0L) "Release request accepted." else "Talkgroup hold request accepted."
                    else -> "Decoder session updated."
                }
                stateValue.value = refreshed.copy(detail = detail, actionStatus = status)
            }
        }
    }

    private fun configureDecoder(target: ReceiverTarget, command: String, mode: String? = null, enabled: Boolean? = null) {
        val current = stateValue.value
        val health = current.detail.health ?: return
        if (current.detail.controlTarget != target || !canConfigureDecoder(current)) return
        if (mode != null && (mode !in health.modes || mode == health.decoderMode)) return
        if (enabled != null && (health.simultaneous == null || enabled == health.simultaneous.enabled)) return
        action { session ->
            session.request("request") {
                put("command", command); put("target", target.json())
                putJsonObject("params") {
                    if (mode != null) { put("mode", mode); put("idleOnly", true) }
                    if (enabled != null) put("enabled", enabled)
                }
            }
            val refreshed = stateValue.value
            if (remote == session && refreshed.detail.controlTarget == target) {
                stateValue.value = refreshed.copy(actionStatus = "Saved on the host for the next start.")
            }
        }
    }

    private fun action(run: suspend (RemoteSession) -> Unit) {
        val session = remote ?: return
        if (actionJob?.isActive == true) return
        stateValue.value = stateValue.value.copy(actionBusy = true, actionStatus = "", actionError = false)
        actionJob = scope.launch {
            try { run(session) }
            catch (error: RemoteFailure) {
                if (remote == session) stateValue.value = stateValue.value.copy(actionStatus = error.message.orEmpty(), actionError = true)
            } finally {
                if (remote == session) stateValue.value = stateValue.value.copy(actionBusy = false)
            }
        }
    }

    private suspend fun <T> secure(block: () -> T): T = withContext(Dispatchers.IO) {
        try { block() } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { throw storageFailure() }
    }

    private fun syncPlayout() {
        val shouldRequestFocus = foreground && wantsPlayback && audioAuthorized && audioNegotiated && peer != null && bandwidth != Bandwidth.TEXT
        if (!shouldRequestFocus) {
            focusRetry?.cancel()
            focusRetry = null
            abandonFocus()
        } else if (!focusRequested && focusRetry?.isActive != true) {
            takeFocus()
            if (!focusRequested) focusRetry = scope.launch {
                while (isActive && !focusRequested) {
                    delay(2_000)
                    takeFocus()
                    applyPlayout()
                    updateMedia()
                }
            }
        }
        applyPlayout()
    }

    private fun takeFocus() {
        val result = audio.requestAudioFocus(focusRequest)
        focused = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        focusRequested = focused || result == AudioManager.AUDIOFOCUS_REQUEST_DELAYED
    }

    private fun abandonFocus() {
        if (focusRequested) audio.abandonAudioFocusRequest(focusRequest)
        focusRequested = false
        focused = false
    }

    private fun focusChanged(change: Int) {
        if (!focusRequested) return
        focused = change == AudioManager.AUDIOFOCUS_GAIN
        if (change == AudioManager.AUDIOFOCUS_LOSS) requestPlayback(false)
        else { applyPlayout(); updateMedia() }
    }

    private fun requestPlayback(value: Boolean) {
        if (!foreground) return
        wantsPlayback = value
        syncPlayout()
        update(stateValue.value.copy(muted = !wantsPlayback))
    }

    private fun applyPlayout() {
        val enabled = foreground && audioAuthorized && audioNegotiated && focused && wantsPlayback && peer != null && bandwidth != Bandwidth.TEXT
        if (enabled != outputEnabled) {
            outputEnabled = enabled
            peer?.setPlayout(enabled)
        }
    }

    private fun resetOutput() {
        audioAuthorized = false
        audioNegotiated = false
        calls = emptyList()
        syncPlayout()
        updateMedia()
    }

    private fun disconnect() {
        job?.cancel()
        finish("Disconnected. Start listening to reconnect.")
    }

    private fun finish(text: String) {
        wantsPlayback = false
        resetOutput()
        stateValue.value = ListeningState(status = text)
        updateMedia()
        stopForeground(STOP_FOREGROUND_REMOVE)
        foreground = false
        media.isActive = false
        if (wakeLock.isHeld) wakeLock.release()
        stopSelf()
    }

    private fun update(next: ListeningState) {
        stateValue.value = next
        updateMedia()
    }

    private data class MediaCard(val playback: Int, val requested: Boolean, val labels: MediaLabels)

    private fun updateMedia() {
        if (!foreground) return
        val playback = when {
            outputEnabled && outputTrackActive && stateValue.value.opusSamples > 0 -> PlaybackState.STATE_PLAYING
            wantsPlayback && bandwidth != Bandwidth.TEXT && (audioAuthorized || stateValue.value.role == null) -> PlaybackState.STATE_BUFFERING
            else -> PlaybackState.STATE_PAUSED
        }
        val current = stateValue.value
        val playing = playback == PlaybackState.STATE_PLAYING
        if (current.playing != playing) stateValue.value = current.copy(playing = playing)
        val privateLabels = if (playback == PlaybackState.STATE_PLAYING && power.isInteractive && !keyguard.isKeyguardLocked) mediaLabels(calls) else null
        val card = MediaCard(playback, wantsPlayback, privateLabels ?: genericLabels)
        if (card == lastMediaState) return
        if (card.labels != lastMediaState?.labels) media.setMetadata(MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, card.labels.title)
            .putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, card.labels.title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, card.labels.subtitle)
            .putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, card.labels.subtitle).build())
        if (card.playback != lastMediaState?.playback) media.setPlaybackState(PlaybackState.Builder()
            .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP)
            .setState(playback, PlaybackState.PLAYBACK_POSITION_UNKNOWN, if (playback == PlaybackState.STATE_PLAYING) 1f else 0f).build())
        lastMediaState = card
        updateMediaNotification()
    }

    // MediaSession notifications are exempt from the runtime notification permission.
    @SuppressLint("NotificationPermission")
    private fun updateMediaNotification() = notifications.notify(NOTIFICATION, notification())

    override fun dump(fd: FileDescriptor, writer: PrintWriter, args: Array<out String>) {
        val current = stateValue.value
        writer.println("active=${current.active} opusSamples=${current.opusSamples} muted=${current.muted} outputEnabled=$outputEnabled outputTrackActive=$outputTrackActive")
    }

    private fun notification(): Notification = Notification.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_eye_notification).setContentTitle((lastMediaState?.labels ?: genericLabels).title)
        .setContentText((lastMediaState?.labels ?: genericLabels).subtitle)
        .setVisibility(Notification.VISIBILITY_PRIVATE).setOnlyAlertOnce(true).setOngoing(true)
        .setPublicVersion(Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_eye_notification)
            .setContentTitle(genericLabels.title).setContentText(genericLabels.subtitle).build())
        .setContentIntent(activityIntent())
        .setStyle(Notification.MediaStyle().setMediaSession(media.sessionToken).setShowActionsInCompactView(0, 1))
        .addAction(Notification.Action.Builder(Icon.createWithResource(this, if (wantsPlayback) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play),
            if (wantsPlayback) "Pause" else "Play", action(MUTE, 1)).build())
        .addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_eye_notification), "Disconnect", action(DISCONNECT, 2)).build())
        .build()

    private fun activityIntent() = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)

    private fun action(name: String, code: Int) = PendingIntent.getService(this, code, Intent(this, ListeningService::class.java)
        .setAction(name), PendingIntent.FLAG_IMMUTABLE)

    override fun onDestroy() {
        scope.cancel()
        resetOutput()
        if (wakeLock.isHeld) wakeLock.release()
        if (stateValue.value.active) stateValue.value = ListeningState(status = "Playback ended.")
        unregisterReceiver(noisy)
        media.release()
        super.onDestroy()
    }

    internal companion object {
        const val CONNECT = "dev.dsdweb.remote.CONNECT"
        const val DISCONNECT = "dev.dsdweb.remote.DISCONNECT"
        const val MUTE = "dev.dsdweb.remote.MUTE"
        const val INVITE = "invite"
        const val ORIGIN = "origin"
        const val INTERNET = "internet"
        const val RECEIVER_SCOPE = "receiver_scope"
        private const val CHANNEL = "receiver-playback"
        private val genericLabels = MediaLabels("DSDWeb Remote", "Receiver playback")
        private const val NOTIFICATION = 1
        private const val WAKE_LOCK_MS = 600_000L
        private val RETRY_DELAYS = longArrayOf(1_000, 2_000, 4_000, 8_000, 15_000, 30_000)
        private val stateValue = MutableStateFlow(ListeningState())
        val state = stateValue.asStateFlow()
    }
}

private fun storageFailure() = RemoteFailure(Failure.STORAGE, "Android could not open or save the device identity and receiver access.")
