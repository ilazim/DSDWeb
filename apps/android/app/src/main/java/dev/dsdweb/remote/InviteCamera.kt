// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import android.util.Size
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BinaryBitmap
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@Composable
internal fun InviteCamera(onClose: () -> Unit, onResult: (String) -> Unit, onUnavailable: () -> Unit) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current
    val view = remember { PreviewView(context).apply {
        implementationMode = PreviewView.ImplementationMode.COMPATIBLE
        scaleType = PreviewView.ScaleType.FIT_CENTER
    } }
    DisposableEffect(view, lifecycle) {
        val main = ContextCompat.getMainExecutor(context)
        val worker = Executors.newSingleThreadExecutor()
        val completed = AtomicBoolean(false)
        val future = ProcessCameraProvider.getInstance(context)
        val preview = Preview.Builder().build().apply { surfaceProvider = view.surfaceProvider }
        val analysis = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setResolutionSelector(ResolutionSelector.Builder()
                .setAspectRatioStrategy(AspectRatioStrategy.RATIO_4_3_FALLBACK_AUTO_STRATEGY)
                .setResolutionStrategy(ResolutionStrategy(Size(640, 480), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER))
                .build())
            .build()
        val reader = QRCodeReader()
        var provider: ProcessCameraProvider? = null
        analysis.setAnalyzer(worker) { image ->
            val text = try { if (completed.get()) null else cameraQr(image, reader) } finally { image.close() }
            if (text != null && completed.compareAndSet(false, true)) main.execute {
                if (provider != null) onResult(text)
            }
        }
        future.addListener({
            if (!completed.get()) {
                try {
                    val camera = future.get()
                    val selector = if (camera.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA
                    else CameraSelector.DEFAULT_FRONT_CAMERA
                    camera.bindToLifecycle(lifecycle, selector, preview, analysis)
                    provider = camera
                } catch (_: Exception) {
                    if (completed.compareAndSet(false, true)) onUnavailable()
                }
            }
        }, main)
        onDispose {
            completed.set(true)
            analysis.clearAnalyzer()
            provider?.unbind(preview, analysis)
            provider = null
            worker.shutdown()
        }
    }
    AlertDialog(onDismissRequest = onClose, title = { Text("Scan invite QR") },
        text = { Box(Modifier.fillMaxWidth().height(280.dp)) { AndroidView(factory = { view }, modifier = Modifier.fillMaxSize()) } },
        confirmButton = { TextButton(onClick = onClose) { Text("Cancel") } })
}

private fun cameraQr(image: ImageProxy, reader: QRCodeReader): String? {
    val plane = image.planes.first()
    if (plane.pixelStride != 1) return null
    val buffer = plane.buffer
    val bytes = ByteArray(plane.rowStride * image.height)
    buffer.get(bytes, 0, minOf(buffer.remaining(), bytes.size))
    val crop = image.cropRect
    val cropped = PlanarYUVLuminanceSource(bytes, plane.rowStride, image.height,
        crop.left, crop.top, crop.width(), crop.height(), false)
    return readQr(cropped, reader)
}

internal fun decodeQr(luminance: ByteArray, stride: Int, height: Int, width: Int, reader: QRCodeReader = QRCodeReader()): String? {
    val source = PlanarYUVLuminanceSource(luminance, stride, height, 0, 0, width, height, false)
    return readQr(source, reader)
}

private fun readQr(source: PlanarYUVLuminanceSource, reader: QRCodeReader): String? {
    return try { reader.decode(BinaryBitmap(HybridBinarizer(source))).text }
    catch (_: ReaderException) { null }
    finally { reader.reset() }
}
