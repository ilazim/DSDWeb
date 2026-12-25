// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.content.Context
import android.media.AudioAttributes
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.RtpTransceiver.RtpTransceiverDirection
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal fun rtcFactory(context: Context, attributes: AudioAttributes,
    outputState: JavaAudioDeviceModule.AudioTrackStateCallback): PeerConnectionFactory {
    PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions())
    val audioDevice = JavaAudioDeviceModule.builder(context)
        .setAudioAttributes(attributes)
        .setAudioTrackStateCallback(outputState)
        .setEnableVolumeLogger(false)
        .createAudioDeviceModule()
    try { return PeerConnectionFactory.builder().setAudioDeviceModule(audioDevice).createPeerConnectionFactory() }
    finally { audioDevice.release() }
}

internal class RtcPeer(factory: PeerConnectionFactory, iceServers: List<PeerConnection.IceServer> = emptyList()) : AutoCloseable {
    private val main = Handler(Looper.getMainLooper())
    private val frames = Channel<ByteArray>(capacity = 64)
    val plotFrames = Channel<ByteArray>(capacity = Channel.CONFLATED)
    private val iceGathered = CompletableDeferred<Unit>()
    private val liveOpen = MutableStateFlow(false)
    private val spectrumOpen = MutableStateFlow(false)
    private val peer = factory.createPeerConnection(PeerConnection.RTCConfiguration(iceServers).apply {
        sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
    }, object : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = Unit
        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) iceGathered.complete(Unit)
        }
        override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
            if (state == PeerConnection.PeerConnectionState.FAILED || state == PeerConnection.PeerConnectionState.CLOSED) {
                frames.close(routeFailure())
            }
        }
        override fun onIceCandidate(candidate: IceCandidate) = Unit
        override fun onIceCandidatesRemoved(candidates: Array<IceCandidate>) = Unit
        override fun onAddStream(stream: MediaStream) = Unit
        override fun onRemoveStream(stream: MediaStream) = Unit
        override fun onDataChannel(channel: DataChannel) {
            main.post { channel.close(); channel.dispose() }
        }
        override fun onRenegotiationNeeded() = Unit
    }) ?: throw routeFailure()

    private val live: DataChannel
    private val spectrum: DataChannel

    init {
        try {
            peer.setAudioRecording(false)
            peer.setAudioPlayout(false)
            live = checkNotNull(peer.createDataChannel("live", DataChannel.Init().apply { ordered = true }))
            try {
                spectrum = checkNotNull(peer.createDataChannel("spectrum", DataChannel.Init().apply {
                    ordered = false
                    maxRetransmits = 0
                }))
            } catch (error: Exception) {
                live.dispose()
                throw error
            }
            live.registerObserver(observer(live, liveOpen, receive = true))
            spectrum.registerObserver(observer(spectrum, spectrumOpen, receive = false))
        } catch (error: Exception) {
            peer.dispose()
            throw error
        }
    }

    private fun observer(channel: DataChannel, open: MutableStateFlow<Boolean>, receive: Boolean) = object : DataChannel.Observer {
        override fun onBufferedAmountChange(previousAmount: Long) = Unit

        override fun onStateChange() {
            val state = channel.state()
            open.value = state == DataChannel.State.OPEN
            if (state == DataChannel.State.CLOSED) frames.close(routeFailure())
        }

        override fun onMessage(buffer: DataChannel.Buffer) {
            // Native buffers are only valid during the callback. Spectrum is intentionally lossy.
            if (buffer.binary || buffer.data.remaining() > if (receive) RELIABLE_BYTES else SIGNAL_BYTES) {
                if (!receive) return
                frames.close(RemoteFailure(Failure.PROTOCOL, "The receiver sent an invalid live frame."))
                return
            }
            val data = ByteArray(buffer.data.remaining())
            buffer.data.get(data)
            if (!receive) plotFrames.trySend(data)
            else if (frames.trySend(data).isFailure) frames.close(RemoteFailure(Failure.PROTOCOL, "Too many live messages."))
        }
    }

    suspend fun offer(): String {
        val offer = checkNotNull(timedSdp { observer -> peer.createOffer(observer, MediaConstraints()) })
        timedSdp { observer -> peer.setLocalDescription(observer, offer) }
        withTimeoutOrNull(3_000) { iceGathered.await() }
        return checkNotNull(peer.localDescription).description
    }

    suspend fun complete(answer: String, timeoutMs: Long = 20_000) {
        timedSdp { observer -> peer.setRemoteDescription(observer, SessionDescription(SessionDescription.Type.ANSWER, answer)) }
        withTimeoutOrNull(timeoutMs) {
            liveOpen.first { it }
            spectrumOpen.first { it }
            Unit
        } ?: throw routeFailure()
    }

    suspend fun answerAudio(sdp: String): String {
        timedSdp { observer -> peer.setRemoteDescription(observer, SessionDescription(SessionDescription.Type.OFFER, sdp)) }
        val answer = checkNotNull(timedSdp { observer -> peer.createAnswer(observer, MediaConstraints()) })
        timedSdp { observer -> peer.setLocalDescription(observer, answer) }
        return checkNotNull(peer.localDescription).description
    }

    fun setPlayout(enabled: Boolean) = peer.setAudioPlayout(enabled)

    fun setVolume(volume: Float) {
        for (receiver in peer.receivers) (receiver.track() as? org.webrtc.AudioTrack)?.setVolume(volume.toDouble())
    }

    fun receivesAudio() = peer.transceivers.any { transceiver ->
        transceiver.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO &&
            transceiver.currentDirection in setOf(RtpTransceiverDirection.RECV_ONLY, RtpTransceiverDirection.SEND_RECV)
    }

    suspend fun receive(): ByteArray = frames.receive()

    fun send(message: JsonObject) {
        val bytes = message.toString().toByteArray()
        if (!live.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))) throw routeFailure()
    }

    suspend fun decodedOpusSamples(): Long? = withTimeoutOrNull(1_000) {
        suspendCancellableCoroutine { continuation ->
            peer.getStats { stats ->
                val entries = stats.statsMap
                val inbound = entries.values.firstOrNull { it.type == "inbound-rtp" && it.members["kind"] == "audio" }
                val codec = entries[inbound?.members?.get("codecId") as? String]?.members?.get("mimeType") as? String
                val samples = if (codec.equals("audio/opus", ignoreCase = true)) {
                    (inbound?.members?.get("totalSamplesReceived") as? Number)?.toLong()
                } else null
                continuation.resume(samples)
            }
        }
    }

    override fun close() {
        frames.cancel()
        plotFrames.cancel()
        live.unregisterObserver()
        spectrum.unregisterObserver()
        live.dispose()
        spectrum.dispose()
        peer.dispose()
    }

    private data class SdpResult(val description: SessionDescription?)

    private suspend fun timedSdp(action: (SdpObserver) -> Unit): SessionDescription? {
        val result = withTimeoutOrNull(8_000) {
            suspendCancellableCoroutine<SdpResult> { continuation ->
                val observer = object : SdpObserver {
                    override fun onCreateSuccess(sdp: SessionDescription) = continuation.resume(SdpResult(sdp))
                    override fun onSetSuccess() = continuation.resume(SdpResult(null))
                    override fun onCreateFailure(error: String) = failure()
                    override fun onSetFailure(error: String) = failure()
                    private fun failure() = continuation.resumeWithException(
                        RemoteFailure(Failure.PROTOCOL, "WebRTC could not negotiate with the receiver."),
                    )
                }
                action(observer)
            }
        } ?: throw routeFailure()
        return result.description
    }
}

internal fun internetIceServers(relay: Relay?): List<PeerConnection.IceServer> = buildList {
    add(PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer())
    if (relay != null) {
        add(PeerConnection.IceServer.builder(relay.urls).setUsername(relay.username).setPassword(relay.credential).createIceServer())
    }
}

internal fun routeFailure() = RemoteFailure(Failure.NO_ROUTE, "The receiver answered but the local WebRTC route failed.")
