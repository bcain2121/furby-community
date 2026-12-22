package app.furby.android

import androidx.compose.animation.core.*
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val Nunito = platformNunito()

@Composable
fun FurbyTheme(dark: Boolean = true, content: @Composable () -> Unit) {
    val palette = if (dark) DarkPalette else LightPalette
    val accent = accentFor(null, palette)
    CompositionLocalProvider(
        LocalPalette provides palette,
        LocalAccent provides accent,
        LocalContentColor provides palette.text,
    ) {
        MaterialTheme(
            colorScheme =
                (if (dark) darkColorScheme() else lightColorScheme()).copy(
                    background = palette.background,
                    surface = palette.surface,
                    surfaceContainer = palette.surface,
                    primary = accent,
                    onPrimary = palette.background,
                    onSurface = palette.text,
                    onSurfaceVariant = palette.muted,
                    onBackground = palette.text,
                    secondary = palette.positive,
                    outline = palette.muted,
                    error = palette.error,
                    onError = palette.background,
                    errorContainer = palette.errorContainer,
                    onErrorContainer = if (dark) palette.text else LightPalette.text,
                ),
            typography =
                Typography(
                    bodyLarge =
                        TextStyle(fontFamily = Nunito, fontSize = 16.sp, lineHeight = 24.sp),
                    bodyMedium =
                        TextStyle(fontFamily = Nunito, fontSize = 14.sp, lineHeight = 20.sp),
                    bodySmall =
                        TextStyle(fontFamily = Nunito, fontSize = 12.sp, lineHeight = 17.sp),
                    titleLarge =
                        TextStyle(
                            fontFamily = Nunito,
                            fontSize = 22.sp,
                            lineHeight = 28.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    titleMedium =
                        TextStyle(
                            fontFamily = Nunito,
                            fontSize = 18.sp,
                            lineHeight = 24.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    titleSmall =
                        TextStyle(
                            fontFamily = Nunito,
                            fontSize = 16.sp,
                            lineHeight = 22.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    headlineLarge =
                        TextStyle(
                            fontFamily = Nunito,
                            fontSize = 26.sp,
                            lineHeight = 32.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    headlineMedium =
                        TextStyle(
                            fontFamily = Nunito,
                            fontSize = 24.sp,
                            lineHeight = 30.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    headlineSmall =
                        TextStyle(
                            fontFamily = Nunito,
                            fontSize = 22.sp,
                            lineHeight = 28.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    labelLarge =
                        TextStyle(
                            fontFamily = Nunito,
                            fontSize = 14.sp,
                            lineHeight = 20.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    labelMedium =
                        TextStyle(
                            fontFamily = Nunito,
                            fontSize = 12.sp,
                            lineHeight = 16.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                    labelSmall =
                        TextStyle(fontFamily = Nunito, fontSize = 12.sp, lineHeight = 16.sp),
                ),
            content = content,
        )
    }
}

@Composable
fun Avatar(
    look: Look,
    dimension: Dp = 52.dp,
    modifier: Modifier = Modifier,
    working: Boolean = false,
    animation: ProduceTaskAnimation =
        if (working) ProduceTaskAnimation.Thinking else ProduceTaskAnimation.Idle,
    forceMotion: Boolean = false,
) {
    val context = LocalPlatformContext.current
    val catalog = remember(context) { CharacterCatalog.load(context) }
    val spec = catalog.shape(look.shape)
    val images = LocalAvatarImages.current
    val bitmap by
        produceState<PlatformBitmap?>(null, look.imageId, images) {
            if (look.mode == "image" && look.imageId != null)
                try {
                    value = images?.bitmap(look.imageId)
                } catch (_: Exception) {
                    value = null
                }
        }
    if (look.mode == "image" && bitmap != null) {
        Image(
            bitmap!!.asImageBitmap(),
            contentDescription = null,
            modifier = modifier.size(dimension).clip(CircleShape),
            contentScale = ContentScale.Crop,
        )
        return
    }
    val color =
        try {
            Color(parseArgb(look.color))
        } catch (_: Exception) {
            Apricot
        }
    val accent = LocalAccent.current
    val activeAnim =
        if (animation != ProduceTaskAnimation.Idle) animation
        else if (working) ProduceTaskAnimation.Thinking
        else ProduceTaskAnimation.Idle
    val animating = activeAnim != ProduceTaskAnimation.Idle && (LocalCompanionMotion.current || forceMotion)
    val cycle =
        if (animating)
            rememberInfiniteTransition(label = "ProduceTaskMotion")
                .animateFloat(
                    0f,
                    1f,
                    infiniteRepeatable(
                        tween(1800, easing = LinearEasing),
                        RepeatMode.Restart,
                    ),
                    label = "ProduceTaskPhase",
                )
        else null
    val phase = cycle?.value
    val pose = if (phase != null) computeProducePose(activeAnim, phase) else ProducePose()
    val bodyBounds = remember(spec) { spec?.body?.getBounds() ?: Rect(12f, 16f, 88f, 88f) }
    Canvas(modifier.size(dimension)) {
        scale(size.width / 100f, size.height / 100f, pivot = Offset.Zero) {
            val w = 100f
            val h = 100f
            val pivot = Offset(bodyBounds.center.x, bodyBounds.bottom)
            withTransform({
                if (phase != null) {
                    translate(left = pose.offsetX, top = pose.offsetY)
                    rotate(degrees = pose.rotation, pivot = pivot)
                    scale(scaleX = pose.scaleX, scaleY = pose.scaleY, pivot = pivot)
                }
            }) {
                if (spec != null) drawProduceBody(spec, color)
                else
                    when (look.shape) {
                        "cloud" -> {
                            drawRoundRect(
                                color,
                                Offset(w * .1f, h * .4f),
                                Size(w * .8f, h * .42f),
                                CornerRadius(w * .2f),
                            )
                            drawCircle(color, w * .22f, Offset(w * .35f, h * .44f))
                            drawCircle(color, w * .24f, Offset(w * .6f, h * .35f))
                            drawCircle(color, w * .18f, Offset(w * .78f, h * .5f))
                        }
                        "bean" -> {
                            val p =
                                Path().apply {
                                    moveTo(w * .18f, h * .75f)
                                    cubicTo(
                                        -w * .05f,
                                        h * .36f,
                                        w * .65f,
                                        -h * .05f,
                                        w * .87f,
                                        h * .23f,
                                    )
                                    cubicTo(
                                        w * 1.07f,
                                        h * .55f,
                                        w * .56f,
                                        h * 1.07f,
                                        w * .18f,
                                        h * .75f,
                                    )
                                    close()
                                }
                            drawPath(p, color)
                        }
                        else -> {
                            val p =
                                Path().apply {
                                    moveTo(w * .12f, h * .78f)
                                    cubicTo(-w * .01f, h * .35f, w * .28f, h * .15f, w * .51f, h * .18f)
                                    cubicTo(w * .81f, h * .13f, w * 1.05f, h * .54f, w * .88f, h * .78f)
                                    cubicTo(w * .8f, h * .91f, w * .23f, h * .94f, w * .12f, h * .78f)
                                    close()
                                }
                            drawPath(p, color)
                            drawLine(
                                color,
                                Offset(w * .48f, h * .19f),
                                Offset(w * .57f, h * .06f),
                                w * .06f,
                                StrokeCap.Round,
                            )
                        }
                    }
                drawCharacterFace(
                    look,
                    spec?.faceX ?: 52f,
                    spec?.faceY ?: 48f,
                    spec?.faceScale ?: 1f,
                    pose.glanceX,
                    animating || working,
                    eyeOffsetY = pose.eyeOffsetY,
                    blinkOverride = if (animating) pose.blink else null,
                )
            }
            if (phase != null) {
                drawProduceTaskOverlay(activeAnim, phase, bodyBounds, accent)
            }
        }
    }
}

@Composable
internal fun WorkingDots() {
    val phase =
        if (LocalCompanionMotion.current)
            rememberInfiniteTransition(label = "Working dots")
                .animateFloat(
                    0f,
                    1f,
                    infiniteRepeatable(tween(1200, easing = LinearEasing)),
                    label = "Typing pulse",
                )
        else null
    val progress = phase?.value
    val color = Sage
    Canvas(Modifier.size(20.dp, 10.dp)) {
        for (i in 0..2) {
            val alpha =
                if (progress == null) .65f
                else
                    (.55f + .4f * kotlin.math.sin((progress * 2 * Math.PI - i * .9).toFloat()))
                        .coerceIn(.15f, .95f)
            drawCircle(
                color.copy(alpha = alpha),
                size.height * .15f,
                Offset(size.width * (.18f + i * .32f), size.height * .5f),
            )
        }
    }
}

@Composable
fun Glyph(
    kind: String,
    color: Color = Stone,
    modifier: Modifier = Modifier,
    dimension: Dp = 25.dp,
) {
    Canvas(modifier.size(dimension)) {
        val w = size.width
        val h = size.height
        val stroke = Stroke(2.dp.toPx(), cap = StrokeCap.Round)
        when (kind) {
            "Desktop" -> {
                drawRoundRect(color, Offset(w * .08f, h * .14f), Size(w * .84f, h * .55f),
                    CornerRadius(w * .08f), style = stroke)
                drawLine(color, Offset(w * .5f, h * .69f), Offset(w * .5f, h * .86f), stroke.width)
                drawLine(color, Offset(w * .32f, h * .86f), Offset(w * .68f, h * .86f), stroke.width, StrokeCap.Round)
            }
            "Search" -> {
                drawCircle(color, w * .27f, Offset(w * .43f, h * .43f), style = stroke)
                drawLine(
                    color,
                    Offset(w * .63f, h * .63f),
                    Offset(w * .88f, h * .88f),
                    stroke.width,
                    StrokeCap.Round,
                )
            }
            "Profile" -> {
                drawCircle(color, w * .18f, Offset(w * .5f, h * .32f), style = stroke)
                drawArc(
                    color,
                    200f,
                    140f,
                    false,
                    Offset(w * .16f, h * .56f),
                    Size(w * .68f, h * .6f),
                    style = stroke,
                )
            }
            "Chat" -> {
                drawRoundRect(
                    color,
                    Offset(w * .13f, h * .1f),
                    Size(w * .74f, h * .65f),
                    CornerRadius(w * .2f),
                    style = stroke,
                )
                val p =
                    Path().apply {
                        moveTo(w * .3f, h * .75f)
                        lineTo(w * .3f, h * .95f)
                        lineTo(w * .5f, h * .75f)
                    }
                drawPath(p, color, style = stroke)
            }
            "Activity" -> {
                drawRoundRect(
                    color,
                    Offset(w * .15f, h * .2f),
                    Size(w * .7f, h * .68f),
                    CornerRadius(w * .1f),
                    style = stroke,
                )
                drawLine(color, Offset(w * .15f, h * .4f), Offset(w * .85f, h * .4f), stroke.width)
                for (x in listOf(.34f, .66f)) drawLine(
                    color,
                    Offset(w * x, h * .08f),
                    Offset(w * x, h * .3f),
                    stroke.width,
                    StrokeCap.Round,
                )
            }
            "Minions" -> {
                drawCircle(color, w * .13f, Offset(w * .32f, h * .26f), style = stroke)
                drawCircle(color, w * .13f, Offset(w * .71f, h * .26f), style = stroke)
                drawRoundRect(
                    color,
                    Offset(w * .05f, h * .47f),
                    Size(w * .56f, h * .4f),
                    CornerRadius(w * .18f),
                    style = stroke,
                )
                drawRoundRect(
                    color,
                    Offset(w * .51f, h * .47f),
                    Size(w * .43f, h * .36f),
                    CornerRadius(w * .15f),
                    style = stroke,
                )
            }
            "Files" -> {
                val p =
                    Path().apply {
                        moveTo(w * .1f, h * .85f)
                        lineTo(w * .1f, h * .2f)
                        lineTo(w * .43f, h * .2f)
                        lineTo(w * .53f, h * .34f)
                        lineTo(w * .9f, h * .34f)
                        lineTo(w * .9f, h * .85f)
                        close()
                    }
                drawPath(p, color, style = stroke)
            }
        }
    }
}
