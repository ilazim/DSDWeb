// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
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
import org.webrtc.PeerConnection

internal data class ListeningState(
    val active: Boolean = false,
    val status: String = "Paste or scan an Internet or LAN invite to listen.",
    val receiver: String = "",
    val role: Role? = null,
    val talkgroups: List<String> = emptyList(),
    val opusSamples: Long = 0,
    val muted: Boolean = false,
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
            .setWillPauseWhenDucked(true).setOnAudioFocusChangeListener(::focusChanged).build()
    }
    private val notifications by lazy { getSystemService(NotificationManager::class.java) }
    private val wakeLock by lazy {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:listen")
            .apply { setReferenceCounted(false) }
    }
    private lateinit var media: MediaSession
    private var job: Job? = null
    private var peer: RtcPeer? = null
    private var audioAuthorized = false
    private var audioNegotiated = false
    private var focused = false
    private var focusRequested = false
    private var foreground = false
    private var muted = false

    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) setMuted(true)
        }
    }

    override fun onCreate() {
        super.onCreate()
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Receiver playback", NotificationManager.IMPORTANCE_LOW))
        media = MediaSession(this, "DSDWeb Remote").apply {
            setSessionActivity(activityIntent())
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() = setMuted(false)
                override fun onPause() = setMuted(true)
                override fun onStop() = disconnect()
            })
        }
        val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(noisy, filter, RECEIVER_NOT_EXPORTED)
        else registerReceiver(noisy, filter)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            DISCONNECT -> disconnect()
            MUTE -> if (job?.isActive == true) setMuted(!muted) else stopSelf(startId)
            CONNECT -> if (job?.isActive != true) {
                muted = false
                try {
                    val notification = notification()
                    if (Build.VERSION.SDK_INT >= 29) {
                        startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
                    } else startForeground(NOTIFICATION, notification)
                    foreground = true
                    media.isActive = true
                    update(ListeningState(active = true, status = "Opening receiver access…"))
                    val invite = intent.getStringExtra(INVITE).orEmpty()
                    val origin = intent.getStringExtra(ORIGIN).orEmpty()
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
                            try { runSession(invite, origin, savedMode) } finally { keepAwake.cancel() }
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

    private suspend fun runSession(input: String, origin: String, savedMode: ConnectionMode) {
        var factory: org.webrtc.PeerConnectionFactory? = null
        try {
            val store = secure { AccessStore(this@ListeningService) }
            val mode = if (input.isBlank()) savedMode else inviteMode(input)
            val target = when (mode) {
                ConnectionMode.LAN -> lanTarget(store, input, origin)
                ConnectionMode.INTERNET -> internetTarget(store, input)
            }
            factory = rtcFactory(applicationContext, attributes)
            val expiry = target.expires?.let { it - System.currentTimeMillis() }
            if (expiry == null) connect(target, factory)
            else {
                val ended = expiry > 0 && withTimeoutOrNull(expiry) { connect(target, factory); true } == true
                if (!ended) {
                    withContext(NonCancellable) { target.revoke() }
                    throw RemoteFailure(Failure.REVOKED, "Saved Internet access has expired.")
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

    private class PlaybackTarget(val mode: ConnectionMode, val hostKey: String, val label: String, val identity: DeviceIdentity,
        val exchange: suspend (String) -> String, val revoke: suspend () -> Unit, val admit: (suspend () -> Unit)? = null,
        val iceServers: suspend () -> List<PeerConnection.IceServer> = { emptyList() }, val expires: Long? = null)

    private suspend fun lanTarget(store: AccessStore, input: String, origin: String): PlaybackTarget {
        val invite = if (input.isBlank()) null else parseInvite(input, origin)
        val receiver = invite?.receiver ?: secure { store.load() }
            ?: throw RemoteFailure(Failure.INVITE, "There is no saved LAN receiver. Paste or scan a LAN invite first.")
        val identity = secure { store.identity() }
        var inviteId = invite?.id
        return PlaybackTarget(ConnectionMode.LAN, receiver.hostKey, receiver.label, identity,
            exchange = { offer -> mailbox.exchange(receiver, pairOffer(offer, receiver.hostKey, inviteId, identity)) },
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
        return PlaybackTarget(ConnectionMode.INTERNET, joined.hostKey, joined.label, identity,
            exchange = { offer -> internet.exchange(joined, offer, identity) },
            revoke = { secure { store.clearInternetSelection(project) } },
            iceServers = { internetIceServers(internet.relay(joined)) }, expires = joined.expires)
    }

    private suspend fun connect(target: PlaybackTarget, factory: org.webrtc.PeerConnectionFactory) {
        var admit = target.admit
        var failures = 0
        while (true) {
            try {
                update(ListeningState(active = true, status = "Connecting to the ${target.mode.display} receiver…", receiver = target.label, muted = muted))
                RtcPeer(factory, target.iceServers()).use { connection ->
                    peer = connection
                    val offer = connection.offer()
                    val answer = target.exchange(offer)
                    update(stateValue.value.copy(status = "Opening the WebRTC route…"))
                    connection.complete(answer)
                    update(stateValue.value.copy(status = "Verifying receiver access…"))
                    val session = RemoteSession(connection, object : SessionListener {
                        override suspend fun admitted(role: Role) {
                            admit?.invoke()
                            admit = null
                            failures = 0
                            roleChanged(role)
                        }

                        override fun roleChanged(role: Role) {
                            val current = stateValue.value
                            audioAuthorized = role.hasAudio
                            if (role.hasAudio) requestFocus() else abandonFocus()
                            applyPlayout()
                            val samples = if (role.hasAudio) current.opusSamples else 0L
                            val status = when {
                                !role.hasAudio -> "Connected. This role cannot listen."
                                samples > 0 -> "Receiving Opus audio"
                                else -> "Waiting for Opus audio…"
                            }
                            update(current.copy(status = status, role = role, talkgroups = emptyList(), opusSamples = samples))
                        }

                        override fun audible(talkgroups: List<String>) {
                            stateValue.value = stateValue.value.copy(talkgroups = talkgroups)
                        }

                        override fun opusSamples(samples: Long) {
                            if (samples <= stateValue.value.opusSamples) return
                            val firstAudio = stateValue.value.opusSamples == 0L
                            val next = stateValue.value.copy(opusSamples = samples, status = "Receiving Opus audio")
                            if (firstAudio) update(next) else stateValue.value = next
                        }

                        override fun negotiated() {
                            audioNegotiated = true
                            applyPlayout()
                        }
                    })
                    session.authenticate(target.hostKey, target.identity, offer, answer)
                    session.listen(answer)
                }
            } catch (failure: RemoteFailure) {
                Log.d("DSDWebRemote", "Session ended: ${failure.reason}; ${failure.cause?.javaClass?.simpleName.orEmpty()}")
                peer = null
                audioAuthorized = false
                audioNegotiated = false
                abandonFocus()
                if (failure.reason == Failure.REVOKED) withContext(NonCancellable) { target.revoke() }
                if (!failure.retryable || admit != null || failures >= RETRY_DELAYS.size) throw failure
                update(ListeningState(active = true, status = "${failure.message} Reconnecting…", receiver = target.label, muted = muted))
                val backoff = RETRY_DELAYS[failures++]
                delay(if (failure.reason == Failure.BUSY && target.mode == ConnectionMode.INTERNET) maxOf(backoff, 8_000) else backoff)
            } finally {
                peer = null
            }
        }
    }

    private suspend fun <T> secure(block: () -> T): T = withContext(Dispatchers.IO) {
        try { block() } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { throw storageFailure() }
    }

    private fun requestFocus() {
        if (muted || focusRequested || !audioAuthorized) return
        focused = audio.requestAudioFocus(focusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        focusRequested = focused
    }

    private fun abandonFocus() {
        if (focusRequested) audio.abandonAudioFocusRequest(focusRequest)
        focusRequested = false
        focused = false
    }

    private fun focusChanged(change: Int) {
        if (!focusRequested) return
        focused = change == AudioManager.AUDIOFOCUS_GAIN
        if (change == AudioManager.AUDIOFOCUS_LOSS) setMuted(true)
        else { applyPlayout(); if (foreground) update(stateValue.value) }
    }

    private fun setMuted(value: Boolean) {
        if (!foreground) return
        muted = value
        if (muted) abandonFocus() else requestFocus()
        applyPlayout()
        update(stateValue.value.copy(muted = muted))
    }

    private fun applyPlayout() { peer?.setPlayout(audioAuthorized && audioNegotiated && focused && !muted) }

    private fun disconnect() {
        job?.cancel()
        finish("Disconnected. Start listening to reconnect.")
    }

    private fun finish(text: String) {
        audioAuthorized = false
        applyPlayout()
        abandonFocus()
        stateValue.value = ListeningState(status = text)
        stopForeground(STOP_FOREGROUND_REMOVE)
        foreground = false
        media.isActive = false
        if (wakeLock.isHeld) wakeLock.release()
        stopSelf()
    }

    private fun update(next: ListeningState) {
        stateValue.value = next
        val playing = next.opusSamples > 0 && audioAuthorized && focused && !muted
        media.setPlaybackState(PlaybackState.Builder().setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_STOP).setState(if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
            PlaybackState.PLAYBACK_POSITION_UNKNOWN, if (playing) 1f else 0f).build())
        if (foreground) updateMediaNotification()
    }

    // MediaSession notifications are exempt from the runtime notification permission.
    @SuppressLint("NotificationPermission")
    private fun updateMediaNotification() = notifications.notify(NOTIFICATION, notification())

    override fun dump(fd: FileDescriptor, writer: PrintWriter, args: Array<out String>) {
        val current = stateValue.value
        writer.println("active=${current.active} opusSamples=${current.opusSamples} muted=${current.muted}")
    }

    private fun notification(): Notification = Notification.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_radio).setContentTitle("DSDWeb Remote").setContentText("Receiver playback")
        .setVisibility(Notification.VISIBILITY_PRIVATE).setOnlyAlertOnce(true).setOngoing(true)
        .setContentIntent(activityIntent())
        .setStyle(Notification.MediaStyle().setMediaSession(media.sessionToken).setShowActionsInCompactView(0, 1))
        .addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_radio), if (muted) "Unmute" else "Mute", action(MUTE, 1)).build())
        .addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_radio), "Disconnect", action(DISCONNECT, 2)).build())
        .build()

    private fun activityIntent() = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)

    private fun action(name: String, code: Int) = PendingIntent.getService(this, code, Intent(this, ListeningService::class.java)
        .setAction(name), PendingIntent.FLAG_IMMUTABLE)

    override fun onDestroy() {
        scope.cancel()
        audioAuthorized = false
        applyPlayout()
        abandonFocus()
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
        private const val CHANNEL = "receiver-playback"
        private const val NOTIFICATION = 1
        private const val WAKE_LOCK_MS = 600_000L
        private val RETRY_DELAYS = longArrayOf(1_000, 2_000, 4_000, 8_000, 15_000, 30_000)
        private val stateValue = MutableStateFlow(ListeningState())
        val state = stateValue.asStateFlow()
    }
}

private fun storageFailure() = RemoteFailure(Failure.STORAGE, "Android could not open or save the device identity and receiver access.")
