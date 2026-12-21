// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import org.bouncycastle.asn1.ASN1Integer
import org.bouncycastle.asn1.ASN1Sequence
import org.bouncycastle.asn1.DERSequence
import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec

internal class DeviceIdentity(publicKey: ECPublicKey, private val privateKey: PrivateKey) {
    val publicKey = base64(byteArrayOf(4) + publicKey.w.affineX.fixed32() + publicKey.w.affineY.fixed32())

    fun sign(statement: ByteArray): String {
        val signature = Signature.getInstance("SHA256withECDSA").apply {
            initSign(privateKey)
            update(statement)
        }.sign()
        // Android Keystore uses ASN.1 DER; the browser transmits fixed-width IEEE P1363.
        val pair = ASN1Sequence.getInstance(signature)
        return base64(ASN1Integer.getInstance(pair.getObjectAt(0)).value.fixed32() +
            ASN1Integer.getInstance(pair.getObjectAt(1)).value.fixed32())
    }
}

private fun BigInteger.fixed32(): ByteArray {
    require(signum() >= 0 && bitLength() <= 256)
    val bytes = toByteArray().takeLast(32).toByteArray()
    return ByteArray(32 - bytes.size) + bytes
}

internal fun verifySignature(key: String, statement: ByteArray, signature: String): Boolean = runCatching {
    val point = unbase64(key)
    val raw = unbase64(signature)
    require(point.size == 65 && point[0] == 4.toByte() && raw.size == 64)
    val params = AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }
        .getParameterSpec(ECParameterSpec::class.java)
    val pub = KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(
        ECPoint(BigInteger(1, point.copyOfRange(1, 33)), BigInteger(1, point.copyOfRange(33, 65))), params,
    ))
    val der = DERSequence(arrayOf(
        ASN1Integer(BigInteger(1, raw.copyOfRange(0, 32))),
        ASN1Integer(BigInteger(1, raw.copyOfRange(32, 64))),
    )).encoded
    Signature.getInstance("SHA256withECDSA").apply { initVerify(pub); update(statement) }.verify(der)
}.getOrDefault(false)
