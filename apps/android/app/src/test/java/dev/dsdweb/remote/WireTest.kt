// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.*
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.zip.Inflater
import java.util.zip.InflaterInputStream

// These vectors use Web Crypto P-256/P1363 and the length-prefixed contexts in packages/remote.
private const val KEY = "BGvk9P9hlC8poPycWp-xpXLNhyiKau0L0nINfUgRqkadpFmlD4IErLUZik4xHxJVejc_hAYeMDAM1EwMVhqqMKA"
private const val INVITE = "dsdweb-invite1.eyJ2IjoxLCJoIjoiQkd2azlQOWhsQzhwb1B5Y1dwLXhwWExOaHlpS2F1MEwwbklOZlVnUnFrYWRwRm1sRDRJRXJMVVppazR4SHhKVmVqY19oQVllTURBTTFFd01WaHFxTUtBIiwiciI6Imxpc3RlbmVyIiwibCI6IkZpeHR1cmUg4oCTIHLDqXNlYXUg8J-TuyIsImkiOiJhRl9CUkRPUDc0NXNDZm9lS0Q0dl9RIiwiZSI6MjAwMDAwMDAwMDAwMCwiYSI6Imh0dHBzOi8vcmVjZWl2ZXIuZXhhbXBsZS50ZXN0Ojg3NjYiLCJzIjoiaVlaVVRKdEN4SENFQWhvSlJjdmtwajl5d1lOZE9zNGE2ZzFqNVIwY2hwSEZIUnpndzdISzlGLXoycWxBTlhWamF1VWRmQlpBTnFSajl2NENJNHFac0EifQ"
internal const val FIXTURE_ANSWER = "dsdweb1.q1YqqSxIVbJSSswrLk8tUtJRKk4pULJSKrM1iCmKyUu0TcvMS08tKijKzCuxKs5I1DUyNVMwMLQyMrYyMbUyM7eysLRydLJydrFydbOikjjIYqVaAA"

class WireTest {
    @Test fun cameraDecoderAcceptsRenderedBrowserJoinFormats() {
        val internet = "https://app.example.test/#join=aF_BRDOP745sCfoeKD4v_Q.$KEY"
        assertEquals(KEY, parseInternetInvite(scan(internet)!!).hostKey)
        assertEquals(KEY, parseInvite(scan("https://receiver.example.test/#join=$INVITE")!!, "", now = 1).receiver.hostKey)
        assertThrows(RemoteFailure::class.java) { inviteMode(scan("https://example.test/unrelated")!!) }
        assertNull(decodeQr(ByteArray(128 * 128) { -1 }, 128, 128, 128))
    }

    private fun scan(text: String): String? {
        val qr = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 480, 480)
        val y = ByteArray(qr.width * qr.height) { index -> if (qr[index % qr.width, index / qr.width]) 0 else -1 }
        return decodeQr(y, qr.width, qr.height, qr.width)
    }
    @Test fun acceptsExistingInviteLinkAndRejectsChangedOrExpiredInvite() {
        val invite = parseInvite("https://app.example.test/#join=$INVITE", "", now = 1)
        assertEquals("Fixture \u2013 r\u00e9seau \uD83D\uDCFB", invite.receiver.label)
        assertEquals("https://receiver.example.test:8766", invite.receiver.origin)
        assertEquals(KEY, invite.receiver.hostKey)
        assertEquals("https://app.example.test", parseInvite(INVITE, "https://app.example.test", now = 1).receiver.origin)

        val payload = parseObject(unbase64(INVITE.substringAfter('.')))
        val changed = JsonObject(payload + ("r" to JsonPrimitive("owner")))
        assertEquals(Failure.INVITE, assertThrows(RemoteFailure::class.java) {
            parseInvite("dsdweb-invite1." + base64(changed.toString().toByteArray()), "", now = 1)
        }.reason)
        assertEquals(Failure.INVITE, assertThrows(RemoteFailure::class.java) { parseInvite(INVITE, "", now = 2_000_000_000_000) }.reason)
        assertEquals(Failure.ORIGIN, assertThrows(RemoteFailure::class.java) { parseInvite(INVITE, "http://app.example.test", now = 1) }.reason)
    }

    @Test fun readsDeflatedAnswerAndVerifiesHostAndClientWebCryptoSignatures() {
        val fp = fingerprint(readAnswer(FIXTURE_ANSWER))
        assertEquals("0123456789abcdef".repeat(4), fp)
        val clientNonce = "K1r1aS_i3DBFrat-QoR6sg"
        val hostNonce = "XhwO7FSD8RSfEYkpgz4Gaw"
        val hostSignature = "onsOXnCIb6x-Dlfsa5uARqKqt_SnWJ2_PUu5ctDuCyn89aVkGbUX9xA4HJ1cVrLQEd8CTlfyVBYZBzhTvzoeRQ"
        assertTrue(verifySignature(KEY, hostStatement(fp, clientNonce, hostNonce, KEY, KEY), hostSignature))
        assertFalse(verifySignature(KEY, hostStatement("0".repeat(64), clientNonce, hostNonce, KEY, KEY), hostSignature))
        assertTrue(verifySignature(KEY, clientStatement(fp, fp, clientNonce, hostNonce, KEY, KEY),
            "JDRr_mGHj9dI9eSo5Gr9AsOhsKDDWWm68V1-gHYbmYI2KgKx-muf9qplX22bk3X1_D3maqeWwm5QN-WwYTRJwg"))
    }

    @Test fun signsExistingOfferFormatAndOmitsInviteFromReconnect() {
        val invite = parseInvite(INVITE, "", now = 1)
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val identity = DeviceIdentity(pair.public as ECPublicKey, pair.private)
        val sdp = readAnswer(FIXTURE_ANSWER)
        for (id in listOf(invite.id, null)) {
            val code = pairOffer(sdp, invite.receiver.hostKey, id, identity)
            assertTrue(code.startsWith("dsdweb-pair1."))
            val inflater = Inflater(true)
            val wire = try {
                InflaterInputStream(unbase64(code.substringAfter('.')).inputStream(), inflater).use { parseObject(it.readBytes()) }
            } finally { inflater.end() }
            assertEquals(id, wire["i"]?.let { (it as JsonPrimitive).content })
            assertEquals(sdp, wire.text("sdp", 32768))
            val digest = base64(MessageDigest.getInstance("SHA-256").digest(sdp.toByteArray()))
            val proof = statement("dsdweb-remote/v1/pair", digest, identity.publicKey, KEY, DEVICE_NAME, id.orEmpty())
            val verifier = Signature.getInstance("SHA256withECDSAinP1363Format")
            verifier.initVerify(pair.public)
            verifier.update(proof)
            assertTrue(verifier.verify(unbase64(wire.text("s", 86))))
        }
    }

    @Test fun rejectsOtherVersionsAndStopsOnlyForUnsolicitedDenial() {
        assertEquals(Failure.PROTOCOL, assertThrows(RemoteFailure::class.java) {
            readHostFrame("""{"v":2,"type":"ready"}""".toByteArray())
        }.reason)
        assertEquals(Failure.PROTOCOL, assertThrows(RemoteFailure::class.java) {
            readHostFrame(ByteArray(RELIABLE_BYTES + 1))
        }.reason)
        val revoked = """{"code":"denied","message":"This device no longer has access."}"""
        val stopped = readHostFrame("""{"v":3,"type":"error","error":$revoked}""".toByteArray()).stopError()
        assertEquals(Failure.REVOKED, stopped?.reason)
        assertFalse(stopped!!.retryable)
        assertNull(readHostFrame("""{"v":3,"type":"error","id":"r1","error":$revoked}""".toByteArray()).stopError())
    }
}
