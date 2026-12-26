// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.graphics.Typeface
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.geometry.Offset
import java.util.Locale

internal enum class AppTheme(val label: String) {
    SYSTEM("System"), DARK("Dark · Graphite"), LIGHT("Light"), GREEN("Green"), AMBER("Amber"), RED("Red"),
}

private val instrumentFace = FontFamily(Typeface.create("sans-serif-condensed", Typeface.NORMAL))
internal val panelShape = RoundedCornerShape(4.dp)
private val eyeBacking = Color(0xFF0A1016)
private val LocalWarningColor = compositionLocalOf { Color(0xFFE8B04A) }

private fun instrumentColors(dark: Boolean, bg: Long, panel: Long, field: Long, rule: Long, edge: Long, text: Long, quiet: Long,
    accent: Long, ink: Long, selected: Long, error: Long): ColorScheme {
    val base = if (dark) darkColorScheme() else lightColorScheme()
    return base.copy(background = Color(bg), onBackground = Color(text), surface = Color(panel), onSurface = Color(text),
        surfaceVariant = Color(field), onSurfaceVariant = Color(quiet), surfaceContainer = Color(field),
        surfaceContainerHigh = Color(field), outline = Color(edge), outlineVariant = Color(rule),
        primary = Color(accent), onPrimary = Color(ink), primaryContainer = Color(selected), onPrimaryContainer = Color(text),
        secondaryContainer = Color(selected), onSecondaryContainer = Color(text), error = Color(error), surfaceTint = Color.Transparent)
}

private val graphite = instrumentColors(true, 0xFF121315, 0xFF16181A, 0xFF1B1D20, 0xFF2A2D31, 0xFF3B4046,
    0xFFF1F3F5, 0xFFA8AFB7, 0xFF5CB8FF, 0xFF04182B, 0xFF18232E, 0xFFFF7A6B)
private val light = instrumentColors(false, 0xFFE6E9E3, 0xFFEEF0EB, 0xFFF6F7F3, 0xFFC3C9BF, 0xFFA9B1A5,
    0xFF1B2228, 0xFF5A646D, 0xFF1F6F54, 0xFFF6F7F3, 0xFFD5E7DD, 0xFFB3261E)
private val green = instrumentColors(true, 0xFF0A0E12, 0xFF0C1115, 0xFF0F161C, 0xFF1E2830, 0xFF345347,
    0xFFD8E8DF, 0xFFA5B9AF, 0xFF4EE6A6, 0xFF04241A, 0xFF11231C, 0xFFFF8B80)
private val amber = instrumentColors(true, 0xFF0B0905, 0xFF0E0B06, 0xFF120E07, 0xFF2E230F, 0xFF604825,
    0xFFF5DCAD, 0xFFC3A677, 0xFFFFB000, 0xFF1A1100, 0xFF2A1F08, 0xFFFF8C73)
private val red = instrumentColors(true, 0xFF0A0505, 0xFF0D0606, 0xFF110808, 0xFF2E1010, 0xFF6B3534,
    0xFFFFD3CD, 0xFFD9A29B, 0xFFFF7669, 0xFF200303, 0xFF351613, 0xFFFF9AAE)

@Composable
internal fun DsdWebTheme(theme: AppTheme, content: @Composable () -> Unit) {
    val colors = when (theme) {
        AppTheme.SYSTEM -> if (androidx.compose.foundation.isSystemInDarkTheme()) graphite else light
        AppTheme.DARK -> graphite
        AppTheme.LIGHT -> light
        AppTheme.GREEN -> green
        AppTheme.AMBER -> amber
        AppTheme.RED -> red
    }
    val warning = if (colors == light) Color(0xFF835015) else Color(0xFFE8B04A)
    val typography = Typography()
    CompositionLocalProvider(LocalWarningColor provides warning) {
        MaterialTheme(colors, typography = typography.copy(
            headlineMedium = typography.headlineMedium.copy(fontFamily = instrumentFace, fontWeight = FontWeight.Bold),
            titleLarge = typography.titleLarge.copy(fontFamily = instrumentFace, fontWeight = FontWeight.Bold),
            titleMedium = typography.titleMedium.copy(fontFamily = instrumentFace, fontWeight = FontWeight.Bold),
            labelLarge = typography.labelLarge.copy(fontFamily = instrumentFace, fontWeight = FontWeight.Bold),
            labelMedium = typography.labelMedium.copy(fontFamily = instrumentFace, fontWeight = FontWeight.Bold, letterSpacing = 0.75.sp),
        ), shapes = Shapes(panelShape, panelShape, panelShape, panelShape, panelShape), content = content)
    }
}

internal enum class Glyph(val path: String) {
    Theme("M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18Zm0 0v18"),
    Disconnect("M10 4H5v16h5m3-12 4 4-4 4m-5-4h12"),
    Live("M2 12h4l3-7 4 14 3-7h6"),
    Listen("M4 13v-1a8 8 0 0 1 16 0v1m-16 0h4v7H6a2 2 0 0 1-2-2Zm16 0h-4v7h2a2 2 0 0 0 2-2Z"),
    Signal("M4 19v-3m5 3v-7m5 7V8m5 11V4"),
    History("M4 11a8 8 0 1 1 2 6m-2-6V5m0 6h6m2-3v4l3 2"),
    Controls("M4 6h8m4 0h4M4 12h3m4 0h9m-16 6h11m4 0h1M12 4v4m-5 2v4m8 2v4"),
    Receiver("M5 5a10 10 0 0 0 0 12m14-12a10 10 0 0 1 0 12M8 8a5.5 5.5 0 0 0 0 6m8-6a5.5 5.5 0 0 1 0 6m-4-3-3 10m3-10 3 10"),
    Lock("M8 10V7a4 4 0 1 1 8 0v3m-9 0h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1Zm5 4v2"),
    Globe("M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18Zm0 0c-5 3-5 15 0 18 5-3 5-15 0-18ZM3 12h18"),
    Wifi("M3 8a14 14 0 0 1 18 0M6 12a9.5 9.5 0 0 1 12 0m-9 4a5 5 0 0 1 6 0m-3 3h.01"),
    Chevron("m9 5 7 7-7 7"),
    Down("m6 9 6 6 6-6"),
    Paste("M8 5H5v15h14V5h-4m-7-2h7v4H8Zm0 8h7m-7 4h7"),
}

@Composable
internal fun FieldIcon(glyph: Glyph, description: String? = null, tint: Color = LocalContentColor.current) {
    val path = remember(glyph) { PathParser().parsePathString(glyph.path).toPath() }
    Canvas(Modifier.size(20.dp).semantics { if (description != null) contentDescription = description }) {
        scale(size.width / 24f, size.height / 24f, Offset.Zero) {
            drawPath(path, tint, style = Stroke(1.7f, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
    }
}

@Composable
internal fun FieldLabel(value: String, modifier: Modifier = Modifier, prominent: Boolean = false) {
    Text(value.uppercase(Locale.ROOT), modifier, style = MaterialTheme.typography.labelMedium,
        color = if (prominent) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
internal fun FieldHeading(value: String, detail: String? = null) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(value, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineMedium)
        if (detail != null) FieldNote(detail)
    }
}

@Composable
internal fun FieldNote(value: String, modifier: Modifier = Modifier, error: Boolean = false) {
    Text(value, modifier, style = MaterialTheme.typography.bodyMedium,
        color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
internal fun FieldStatus(value: String, signal: Boolean = false, warning: Boolean = false, live: Boolean = false) {
    val color = when {
        warning -> LocalWarningColor.current
        signal -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Row(Modifier.then(if (live) Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite } else Modifier),
        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Spacer(Modifier.size(6.dp).background(color))
        Text(value.uppercase(Locale.ROOT), style = MaterialTheme.typography.labelMedium, color = color)
    }
}

@Composable
internal fun FieldPanel(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Surface(modifier.fillMaxWidth(), shape = panelShape, border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline)) {
        Column(content = content)
    }
}

@Composable
internal fun PanelBar(title: String, body: (@Composable () -> Unit)? = null) {
    Row(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        FieldLabel(title, Modifier.weight(1f).semantics { heading() }, prominent = true)
        body?.invoke()
    }
    HorizontalDivider(color = MaterialTheme.colorScheme.outline)
}

@Composable
internal fun FieldRule(title: String, detail: String? = null) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        FieldLabel(title, Modifier.semantics { heading() }, prominent = true)
        HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.outline)
        if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace))
    }
}

@Composable
internal fun FieldKey(value: String, modifier: Modifier = Modifier, enabled: Boolean = true, primary: Boolean = false, onClick: () -> Unit) {
    val label: @Composable RowScope.() -> Unit = { Text(value.uppercase(Locale.ROOT), style = MaterialTheme.typography.labelLarge) }
    val sized = modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)
    val padding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)
    if (primary) Button(onClick, sized, enabled, shape = panelShape, contentPadding = padding, content = label)
    else OutlinedButton(onClick, sized, enabled, shape = panelShape, contentPadding = padding, content = label)
}

@Composable
internal fun FieldTopBar(theme: AppTheme, onTheme: (AppTheme) -> Unit, onDisconnect: (() -> Unit)? = null) {
    var open by remember { mutableStateOf(false) }
    Surface(color = MaterialTheme.colorScheme.surface) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 14.dp), verticalAlignment = Alignment.CenterVertically) {
            Image(painterResource(R.drawable.ic_eye_brand), null,
                Modifier.size(36.dp).background(eyeBacking, panelShape).border(1.dp, Color(0xFF394549), panelShape).padding(4.dp))
            Column(Modifier.weight(1f).padding(horizontal = 10.dp, vertical = 6.dp)) {
                Text("DSDWeb", style = MaterialTheme.typography.titleSmall.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold))
                FieldLabel("Remote")
            }
            Box {
                IconButton({ open = true }) { FieldIcon(Glyph.Theme, "Theme") }
                DropdownMenu(open, { open = false }) {
                    for (option in AppTheme.entries) DropdownMenuItem(
                        text = { Text(if (option == theme) "${option.label} (current)" else option.label) },
                        onClick = { onTheme(option); open = false })
                }
            }
            if (onDisconnect != null) IconButton(onDisconnect) { FieldIcon(Glyph.Disconnect, "Disconnect") }
        }
    }
    HorizontalDivider(color = MaterialTheme.colorScheme.outline)
}
