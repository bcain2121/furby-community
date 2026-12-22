package app.furby.android

import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.PathParser
import org.json.JSONObject

internal data class CharacterChoice(val id: String, val label: String)

internal data class CharacterColor(val name: String, val hex: String)

internal data class ProduceShape(
    val id: String,
    val label: String,
    val group: String,
    val body: Path,
    val leaves: Path?,
    val stem: Path?,
    val stemFilled: Boolean,
    val detail: Path?,
    val faceX: Float,
    val faceY: Float,
    val faceScale: Float,
)

internal data class CharacterCatalog(
    val shapes: List<ProduceShape>,
    val colors: List<CharacterColor>,
    val faces: List<CharacterChoice>,
    val glasses: List<CharacterChoice>,
) {
    fun shape(id: String) = shapes.firstOrNull { it.id == id }

    companion object {
        @Volatile private var cached: CharacterCatalog? = null

        @Synchronized
        fun load(context: PlatformContext): CharacterCatalog {
            cached?.let {
                return it
            }
            val data =
                JSONObject(
                    context.applicationContext.assets
                        .open("character-catalog.json")
                        .bufferedReader()
                        .use { it.readText() }
                )
            fun path(value: String) =
                if (value.isBlank()) null else PathParser().parsePathString(value).toPath()
            fun choices(key: String) =
                data.getJSONArray(key).items {
                    CharacterChoice(it.getString("id"), it.getString("label"))
                }
            return CharacterCatalog(
                    data.getJSONArray("shapes").items { j ->
                        val face = j.getJSONObject("face")
                        ProduceShape(
                            j.getString("id"),
                            j.getString("label"),
                            j.getString("group"),
                            checkNotNull(path(j.getString("path"))),
                            path(j.getString("leaf")),
                            path(j.getString("stem")),
                            j.getString("stem").trim().endsWith("Z"),
                            path(j.getString("detail")),
                            face.getDouble("x").toFloat(),
                            face.getDouble("y").toFloat(),
                            face.getDouble("scale").toFloat(),
                        )
                    },
                    data.getJSONArray("colors").items {
                        CharacterColor(it.getString("name"), it.getString("hex"))
                    },
                    choices("faces"),
                    choices("glasses"),
                )
                .also { cached = it }
        }
    }
}

/** All geometry is authored in a 100-unit square. No dark outer contour. */
internal fun DrawScope.drawProduceBody(spec: ProduceShape, color: Color) {
    val bounds = spec.body.getBounds()
    translate(top = 1.2f) { drawPath(spec.body, Color.Black.copy(alpha = .13f)) }
    drawPath(
        spec.body,
        Brush.linearGradient(
            listOf(lerp(color, Color.White, .28f), color, lerp(color, Color.Black, .18f)),
            bounds.topLeft,
            bounds.bottomRight,
        ),
    )
    spec.detail?.let {
        drawPath(
            it,
            Color.Black.copy(alpha = .18f),
            style = Stroke(1.65f, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
    }
    spec.stem?.let {
        if (spec.stemFilled) drawPath(it, Color(0xFF82644B))
        else drawPath(it, Color(0xFF82644B), style = Stroke(3.4f, cap = StrokeCap.Round))
    }
    spec.leaves?.let {
        drawPath(
            it,
            Brush.linearGradient(
                listOf(Color(0xFFACCE8D), Color(0xFF608D6E)),
                Offset(30f, 5f),
                Offset(65f, 35f),
            ),
        )
    }
}

internal fun DrawScope.drawCharacterFace(
    look: Look,
    x: Float,
    y: Float,
    factor: Float,
    glance: Float,
    working: Boolean,
    eyeOffsetY: Float = 0f,
    blinkOverride: Boolean? = null,
) {
    translate(x, y) {
        scale(factor, factor, pivot = Offset.Zero) {
            val ink = DarkPalette.background
            val shift = if (working) glance * 1.8f else 0f
            val eyeY = if (working) eyeOffsetY.coerceIn(-2.5f, 2.5f) else 0f
            val blink = blinkOverride ?: (working && kotlin.math.abs(glance) > .97f)
            fun line(a: Offset, b: Offset, width: Float = 2.6f, color: Color = ink) {
                drawLine(color, a, b, width, StrokeCap.Round)
            }
            fun curve(points: FloatArray, width: Float = 2.4f, color: Color = ink) {
                val p =
                    Path().apply {
                        moveTo(points[0], points[1])
                        quadraticTo(points[2], points[3], points[4], points[5])
                    }
                drawPath(p, color, style = Stroke(width, cap = StrokeCap.Round))
            }
            for (side in listOf(-1f, 1f)) {
                val eye = side * 9f + shift
                when {
                    blink -> line(Offset(eye - 2.3f, eyeY), Offset(eye + 2.3f, eyeY), 2.7f)
                    look.face == "sleepy" || look.face == "cheeky" ->
                        curve(floatArrayOf(eye - 3f, eyeY, eye, 4f + eyeY, eye + 3f, eyeY))
                    look.face == "wink" && side < 0 ->
                        curve(floatArrayOf(eye - 3f, 1f + eyeY, eye, -3f + eyeY, eye + 3f, 1f + eyeY))
                    look.face == "surprised" -> drawCircle(ink, 3.5f, Offset(eye, eyeY))
                    else -> line(Offset(eye, -3.5f + eyeY), Offset(eye, 3.5f + eyeY), 5.7f)
                }
            }
            when (look.face) {
                "smile",
                "wink",
                "sleepy" -> curve(floatArrayOf(-7f, 14f, 0f, 22f, 7f, 14f))
                "grin" -> {
                    drawRoundRect(ink, Offset(-9f, 11f), Size(18f, 13f), CornerRadius(6f))
                    drawRoundRect(
                        DarkPalette.text,
                        Offset(-6f, 12.5f),
                        Size(12f, 3f),
                        CornerRadius(1f),
                    )
                }
                "surprised" -> drawOval(ink, Offset(-4f, 12f), Size(8f, 11f))
                "cheeky" -> {
                    curve(floatArrayOf(-7f, 13f, 0f, 20f, 8f, 11f))
                    drawRoundRect(
                        Color(0xFFE899A5),
                        Offset(1f, 16f),
                        Size(6f, 5f),
                        CornerRadius(2.5f),
                    )
                }
                "determined" -> {
                    line(Offset(-13f, -9f), Offset(-6f, -7f), 2.2f)
                    line(Offset(6f, -7f), Offset(13f, -9f), 2.2f)
                    line(Offset(-5f, 16f), Offset(5f, 15f), 2.3f)
                }
            }
            if (look.glasses != "none") {
                val lens =
                    Brush.linearGradient(
                        listOf(Color(0xFF343A3C), DarkPalette.background),
                        Offset(-20f, -7f),
                        Offset(14f, 9f),
                    )
                for (side in listOf(-1f, 1f)) {
                    val center = side * 9f
                    when (look.glasses) {
                        "round" -> drawCircle(lens, 7f, Offset(center, 0f))
                        "cat-eye" -> {
                            val p =
                                Path().apply {
                                    moveTo(center - 8f, -6f)
                                    lineTo(center + 8f, -8f)
                                    quadraticTo(center + 8f, 8f, center, 7f)
                                    quadraticTo(center - 7f, 7f, center - 8f, -6f)
                                    close()
                                }
                            drawPath(p, lens)
                        }
                        "aviator" -> {
                            val p =
                                Path().apply {
                                    moveTo(center - 7f, -5f)
                                    quadraticTo(center, -9f, center + 7f, -5f)
                                    quadraticTo(center + 8f, 5f, center + 1f, 9f)
                                    quadraticTo(center - 7f, 7f, center - 7f, -5f)
                                    close()
                                }
                            drawPath(p, lens)
                        }
                        else ->
                            drawRoundRect(
                                lens,
                                Offset(center - 7.5f, -6f),
                                Size(15f, 13f),
                                CornerRadius(3f),
                            )
                    }
                    val glint = if (working) glance else 0f
                    line(
                        Offset(center - 4f + glint, -3f),
                        Offset(center - 1f + glint, -4f),
                        1.5f,
                        DarkPalette.text.copy(alpha = .5f),
                    )
                }
                line(Offset(-3f, -1f), Offset(3f, -1f), 2.4f)
                line(Offset(-21f, -3f), Offset(-15f, -1f), 2.4f)
                line(Offset(15f, -1f), Offset(21f, -3f), 2.4f)
            }
        }
    }
}
