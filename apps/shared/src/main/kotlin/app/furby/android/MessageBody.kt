package app.furby.android

import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.sp
import java.net.URI
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.commonmark.node.*
import org.commonmark.node.Paragraph as MarkdownParagraph
import org.commonmark.node.Text as MarkdownText
import org.commonmark.parser.Parser

private val messageParser = Parser.builder().maxOpenBlockParsers(64).maxInlineNesting(64).build()
private val bareUrlPattern =
    Regex("(?i)\\b(?:https?://[^\\s<>\"]+|mailto:[A-Z0-9._%+\\-]+@[A-Z0-9.\\-]+\\.[A-Z]{2,})")

private data class FormatCacheKey(
    val text: String,
    val linkColor: Color,
    val palette: ThemePalette,
    val textBackground: Color,
    val linkHandler: ((String) -> Unit)?,
)

private object FormattedMessageCache {
    private const val MAX_ENTRIES = 48
    private val map =
        object : LinkedHashMap<FormatCacheKey, AnnotatedString>(MAX_ENTRIES, 0.75f, true) {
            override fun removeEldestEntry(
                eldest: MutableMap.MutableEntry<FormatCacheKey, AnnotatedString>?
            ): Boolean = size > MAX_ENTRIES
        }

    @Synchronized fun get(key: FormatCacheKey): AnnotatedString? = map[key]

    @Synchronized
    fun put(key: FormatCacheKey, value: AnnotatedString) {
        map[key] = value
    }
}

private val latexCommands: List<Pair<String, String>> =
    listOf(
            "\\\\Longleftrightarrow" to "⇔",
            "\\\\Longrightarrow" to "⇒",
            "\\\\Longleftarrow" to "⇐",
            "\\\\longrightarrow" to "→",
            "\\\\longleftarrow" to "←",
            "\\\\leftrightarrow" to "↔",
            "\\\\Leftrightarrow" to "⇔",
            "\\\\rightarrow" to "→",
            "\\\\leftarrow" to "←",
            "\\\\Rightarrow" to "⇒",
            "\\\\Leftarrow" to "⇐",
            "\\\\mapsto" to "↦",
            "\\\\varepsilon" to "ε",
            "\\\\vartheta" to "ϑ",
            "\\\\varphi" to "φ",
            "\\\\subseteq" to "⊆",
            "\\\\supseteq" to "⊇",
            "\\\\emptyset" to "∅",
            "\\\\varnothing" to "∅",
            "\\\\partial" to "∂",
            "\\\\approx" to "≈",
            "\\\\propto" to "∝",
            "\\\\otimes" to "⊗",
            "\\\\oplus" to "⊕",
            "\\\\dagger" to "†",
            "\\\\langle" to "⟨",
            "\\\\rangle" to "⟩",
            "\\\\lfloor" to "⌊",
            "\\\\rfloor" to "⌋",
            "\\\\lceil" to "⌈",
            "\\\\rceil" to "⌉",
            "\\\\infty" to "∞",
            "\\\\nabla" to "∇",
            "\\\\equiv" to "≡",
            "\\\\simeq" to "≃",
            "\\\\cong" to "≅",
            "\\\\notin" to "∉",
            "\\\\subset" to "⊂",
            "\\\\supset" to "⊃",
            "\\\\forall" to "∀",
            "\\\\exists" to "∃",
            "\\\\times" to "×",
            "\\\\cdot" to "·",
            "\\\\hbar" to "ℏ",
            "\\\\quad" to "  ",
            "\\\\qquad" to "   ",
            "\\\\alpha" to "α",
            "\\\\beta" to "β",
            "\\\\gamma" to "γ",
            "\\\\delta" to "δ",
            "\\\\epsilon" to "ε",
            "\\\\zeta" to "ζ",
            "\\\\theta" to "θ",
            "\\\\kappa" to "κ",
            "\\\\lambda" to "λ",
            "\\\\sigma" to "σ",
            "\\\\upsilon" to "υ",
            "\\\\omega" to "ω",
            "\\\\Gamma" to "Γ",
            "\\\\Delta" to "Δ",
            "\\\\Theta" to "Θ",
            "\\\\Lambda" to "Λ",
            "\\\\Sigma" to "Σ",
            "\\\\Upsilon" to "Υ",
            "\\\\Omega" to "Ω",
            "\\\\oint" to "∮",
            "\\\\prod" to "∏",
            "\\\\perp" to "⊥",
            "\\\\parallel" to "∥",
            "\\\\circ" to "∘",
            "\\\\star" to "⋆",
            "\\\\eta" to "η",
            "\\\\iota" to "ι",
            "\\\\rho" to "ρ",
            "\\\\tau" to "τ",
            "\\\\phi" to "φ",
            "\\\\chi" to "χ",
            "\\\\psi" to "ψ",
            "\\\\Phi" to "Φ",
            "\\\\Psi" to "Ψ",
            "\\\\neq" to "≠",
            "\\\\leq" to "≤",
            "\\\\geq" to "≥",
            "\\\\iff" to "⇔",
            "\\\\sim" to "∼",
            "\\\\cup" to "∪",
            "\\\\cap" to "∩",
            "\\\\int" to "∫",
            "\\\\sum" to "∑",
            "\\\\ell" to "ℓ",
            "\\\\ast" to "*",
            "\\\\lim" to "lim",
            "\\\\max" to "max",
            "\\\\min" to "min",
            "\\\\sup" to "sup",
            "\\\\inf" to "inf",
            "\\\\sin" to "sin",
            "\\\\cos" to "cos",
            "\\\\tan" to "tan",
            "\\\\exp" to "exp",
            "\\\\log" to "log",
            "\\\\det" to "det",
            "\\\\mu" to "μ",
            "\\\\nu" to "ν",
            "\\\\xi" to "ξ",
            "\\\\pi" to "π",
            "\\\\Xi" to "Ξ",
            "\\\\Pi" to "Π",
            "\\\\pm" to "±",
            "\\\\mp" to "∓",
            "\\\\ne" to "≠",
            "\\\\le" to "≤",
            "\\\\ge" to "≥",
            "\\\\ll" to "≪",
            "\\\\gg" to "≫",
            "\\\\in" to "∈",
            "\\\\to" to "→",
            "\\\\ln" to "ln",
            "\\\\Tr" to "Tr",
            "\\\\Re" to "Re",
            "\\\\Im" to "Im",
        )
        .sortedByDescending { it.first.length }

private val latexCommandRegexes: List<Pair<Regex, String>> =
    latexCommands.map { (cmd, repl) -> Regex(cmd + "(?![A-Za-z])") to repl }

private val superscriptMap =
    mapOf(
        '0' to '⁰',
        '1' to '¹',
        '2' to '²',
        '3' to '³',
        '4' to '⁴',
        '5' to '⁵',
        '6' to '⁶',
        '7' to '⁷',
        '8' to '⁸',
        '9' to '⁹',
        '+' to '⁺',
        '-' to '⁻',
        '=' to '⁼',
        '(' to '⁽',
        ')' to '⁾',
        'n' to 'ⁿ',
        'i' to 'ⁱ',
        'T' to 'ᵀ',
    )

private val subscriptMap =
    mapOf(
        '0' to '₀',
        '1' to '₁',
        '2' to '₂',
        '3' to '₃',
        '4' to '₄',
        '5' to '₅',
        '6' to '₆',
        '7' to '₇',
        '8' to '₈',
        '9' to '₉',
        '+' to '₊',
        '-' to '₋',
        '=' to '₌',
        '(' to '₍',
        ')' to '₎',
        'a' to 'ₐ',
        'e' to 'ₑ',
        'h' to 'ₕ',
        'i' to 'ᵢ',
        'j' to 'ⱼ',
        'k' to 'ₖ',
        'l' to 'ₗ',
        'm' to 'ₘ',
        'n' to 'ₙ',
        'o' to 'ₒ',
        'p' to 'ₚ',
        'r' to 'ᵣ',
        's' to 'ₛ',
        't' to 'ₜ',
        'u' to 'ᵤ',
        'v' to 'ᵥ',
        'x' to 'ₓ',
    )

private val blackboardMap =
    mapOf('R' to "ℝ", 'C' to "ℂ", 'Z' to "ℤ", 'N' to "ℕ", 'Q' to "ℚ", 'H' to "ℍ")

private val calligraphicMap =
    mapOf('H' to "ℋ", 'L' to "ℒ", 'O' to "𝒪", 'F' to "ℱ", 'P' to "𝒫")

private val textWrapperRegex =
    Regex("\\\\(?:text|textbf|textit|textrm|textsf|texttt|mathrm|mathbf|mathsf|mathit|operatorname)\\{([^{}]*)\\}")
private val mathbbRegex = Regex("\\\\mathbb\\{([^{}]*)\\}")
private val mathcalRegex = Regex("\\\\mathcal\\{([^{}]*)\\}")
private val sizingRegex =
    Regex("\\\\(?:left|right|big|Big|bigg|Bigg|bigl|bigr|Bigl|Bigr|displaystyle|textstyle|scriptstyle)(?![A-Za-z])")
private val accentBraceRegex = Regex("\\\\(hat|bar|overline|vec|tilde|dot)\\{([^{}]*)\\}")
private val accentSingleRegex = Regex("\\\\(hat|bar|vec|tilde|dot)\\s+([A-Za-z0-9α-ωΑ-Ω])")
private val quickHalfRegex = Regex("\\\\[td]?frac\\s*1\\s*2(?![0-9])")
private val quickQuarterRegex = Regex("\\\\[td]?frac\\s*1\\s*4(?![0-9])")
private val quickThreeQuarterRegex = Regex("\\\\[td]?frac\\s*3\\s*4(?![0-9])")
private val fracBraceRegex = Regex("\\\\[td]?frac\\{([^{}]*)\\}\\{([^{}]*)\\}")
private val sqrtBraceRegex = Regex("\\\\sqrt\\{([^{}]*)\\}")
private val sqrtTokenRegex = Regex("\\\\sqrt\\s*([A-Za-z0-9α-ωΑ-Ω])")
private val supBraceRegex = Regex("\\^\\{([^{}]+)\\}")
private val supSingleRegex = Regex("\\^([0-9+\\-=niT*])")
private val subBraceRegex = Regex("_\\{([^{}]+)\\}")
private val subSingleRegex = Regex("_([0-9aehijklmnoprstuvx])(?![A-Za-z0-9])")

private fun applyCombiningAccent(kind: String, target: String): String {
    val trimmed = target.trim()
    if (trimmed.isEmpty()) return ""
    val mark =
        when (kind) {
            "hat" -> "\u0302"
            "bar", "overline" -> "\u0304"
            "vec" -> "\u20D7"
            "tilde" -> "\u0303"
            "dot" -> "\u0307"
            else -> ""
        }
    return trimmed + mark
}

private fun isSimpleMathAtom(value: String): Boolean {
    val t = value.trim()
    if (t.isEmpty()) return true
    return t.all {
        it.isLetterOrDigit() ||
            it in "αβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΥΦΨΩℏ∂∇∞⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻₀₁₂₃₄₅₆₇₈₉√|⟨⟩\u0302\u0304\u20D7\u0303\u0307"
    }
}

private fun wrapMathFractionPart(value: String): String {
    val t = value.trim()
    return if (isSimpleMathAtom(t)) t else "($t)"
}

internal fun humanizeLatexMath(raw: String): String {
    var s = raw.trim()
    if (s.isEmpty()) return ""
    s = s.replace("\\\\", "\n")
    s = quickHalfRegex.replace(s, "½")
    s = quickQuarterRegex.replace(s, "¼")
    s = quickThreeQuarterRegex.replace(s, "¾")
    repeat(4) {
        s =
            mathbbRegex.replace(s) { m ->
                val inner = m.groupValues[1].trim()
                if (inner.length == 1) blackboardMap[inner[0]] ?: inner else inner
            }
        s =
            mathcalRegex.replace(s) { m ->
                val inner = m.groupValues[1].trim()
                if (inner.length == 1) calligraphicMap[inner[0]] ?: inner else inner
            }
        s = textWrapperRegex.replace(s) { m -> m.groupValues[1] }
    }
    s = sizingRegex.replace(s, "")
    for ((rx, repl) in latexCommandRegexes) {
        s = rx.replace(s, Regex.escapeReplacement(repl))
    }
    repeat(4) {
        s =
            accentBraceRegex.replace(s) { m ->
                applyCombiningAccent(m.groupValues[1], m.groupValues[2])
            }
        s =
            accentSingleRegex.replace(s) { m ->
                applyCombiningAccent(m.groupValues[1], m.groupValues[2])
            }
        s =
            sqrtBraceRegex.replace(s) { m ->
                val inner = m.groupValues[1].trim()
                if (inner.length <= 2 && isSimpleMathAtom(inner)) "√$inner" else "√($inner)"
            }
        s = sqrtTokenRegex.replace(s) { m -> "√" + m.groupValues[1] }
        s =
            fracBraceRegex.replace(s) { m ->
                wrapMathFractionPart(m.groupValues[1]) +
                    "/" +
                    wrapMathFractionPart(m.groupValues[2])
            }
    }
    s =
        s.replace("\\,", " ")
            .replace("\\;", " ")
            .replace("\\:", " ")
            .replace("\\ ", " ")
            .replace("\\!", "")
    s = s.replace("\\{", "{").replace("\\}", "}").replace("\\|", "‖").replace("\\%", "%")
    s =
        supBraceRegex.replace(s) { m ->
            val inner = m.groupValues[1].trim()
            if (inner == "*") "*"
            else if (inner.isNotEmpty() && inner.all { it in superscriptMap })
                inner.map { superscriptMap.getValue(it) }.joinToString("")
            else "^($inner)"
        }
    s =
        supSingleRegex.replace(s) { m ->
            val ch = m.groupValues[1][0]
            if (ch == '*') "*" else superscriptMap[ch]?.toString() ?: ("^" + ch)
        }
    s =
        subBraceRegex.replace(s) { m ->
            val inner = m.groupValues[1].trim()
            if (inner.isNotEmpty() && inner.all { it in subscriptMap })
                inner.map { subscriptMap.getValue(it) }.joinToString("")
            else if (inner.all { it.isLetterOrDigit() }) "_$inner"
            else "_($inner)"
        }
    s =
        subSingleRegex.replace(s) { m ->
            val ch = m.groupValues[1][0]
            subscriptMap[ch]?.toString() ?: ("_" + ch)
        }
    s =
        s.lines()
            .map { it.trim().replace(Regex(" {2,}"), " ") }
            .filter { it.isNotEmpty() }
            .joinToString(" ")
    return s.trim()
}

private fun escapeMarkdownInline(text: String): String {
    val out = StringBuilder(text.length + 8)
    for (ch in text) {
        if (ch in "\\*_`[]<>") out.append('\\')
        out.append(ch)
    }
    return out.toString()
}

/** Converts LaTeX \[...\], $$...$$, and \(...\) outside code blocks/spans into clean readable math. */
internal fun normalizeLatexMath(markdown: String): String {
    if ('\\' !in markdown && "$$" !in markdown) return markdown
    val out = StringBuilder(markdown.length)
    var i = 0
    val n = markdown.length
    var atLineStart = true
    while (i < n) {
        // Preserve fenced code blocks verbatim.
        if (atLineStart) {
            var spaces = 0
            while (i + spaces < n && markdown[i + spaces] == ' ' && spaces < 4) spaces++
            if (spaces < 4 && i + spaces + 3 <= n) {
                val fenceChar = markdown[i + spaces]
                if (
                    (fenceChar == '`' || fenceChar == '~') &&
                        markdown[i + spaces + 1] == fenceChar &&
                        markdown[i + spaces + 2] == fenceChar
                ) {
                    var fenceLen = 3
                    while (
                        i + spaces + fenceLen < n && markdown[i + spaces + fenceLen] == fenceChar
                    ) {
                        fenceLen++
                    }
                    val lineEnd = markdown.indexOf('\n', i)
                    if (lineEnd < 0) {
                        out.append(markdown, i, n)
                        return out.toString()
                    }
                    out.append(markdown, i, lineEnd + 1)
                    i = lineEnd + 1
                    while (i < n) {
                        val nextEnd = markdown.indexOf('\n', i).let { if (it < 0) n else it }
                        val line = markdown.substring(i, nextEnd)
                        val trimmed = line.trimStart()
                        val closing =
                            (line.length - trimmed.length) < 4 &&
                                trimmed.startsWith(fenceChar.toString().repeat(fenceLen)) &&
                                trimmed.dropWhile { it == fenceChar }.trim().isEmpty()
                        if (nextEnd < n) {
                            out.append(markdown, i, nextEnd + 1)
                            i = nextEnd + 1
                        } else {
                            out.append(markdown, i, n)
                            i = n
                        }
                        if (closing) break
                    }
                    atLineStart = true
                    continue
                }
            }
        }
        val c = markdown[i]
        // Preserve inline backtick code spans verbatim.
        if (c == '`') {
            var tickLen = 1
            while (i + tickLen < n && markdown[i + tickLen] == '`') tickLen++
            val ticks = "`".repeat(tickLen)
            val closeIdx = markdown.indexOf(ticks, i + tickLen)
            if (closeIdx >= 0) {
                out.append(markdown, i, closeIdx + tickLen)
                atLineStart = markdown.substring(i, closeIdx + tickLen).endsWith("\n")
                i = closeIdx + tickLen
                continue
            } else {
                out.append(ticks)
                i += tickLen
                atLineStart = false
                continue
            }
        }
        // Display math: \[ ... \]
        if (c == '\\' && i + 1 < n && markdown[i + 1] == '[') {
            val closeIdx = markdown.indexOf("\\]", i + 2)
            val body =
                if (closeIdx >= 0) markdown.substring(i + 2, closeIdx)
                else markdown.substring(i + 2)
            val humanized = humanizeLatexMath(body)
            if (humanized.isNotEmpty()) {
                if (out.isNotEmpty() && !out.endsWith("\n\n")) {
                    if (!out.endsWith("\n")) out.append('\n')
                    out.append('\n')
                }
                out.append("```furbymath\n").append(humanized).append("\n```\n\n")
                atLineStart = true
            }
            i = if (closeIdx >= 0) closeIdx + 2 else n
            while (i < n && (markdown[i] == ' ' || markdown[i] == '\r')) i++
            if (i < n && markdown[i] == '\n') i++
            continue
        }
        // Display math: $$ ... $$
        if (c == '$' && i + 1 < n && markdown[i + 1] == '$') {
            val closeIdx = markdown.indexOf("$$", i + 2)
            if (closeIdx >= 0) {
                val humanized = humanizeLatexMath(markdown.substring(i + 2, closeIdx))
                if (humanized.isNotEmpty()) {
                    if (out.isNotEmpty() && !out.endsWith("\n\n")) {
                        if (!out.endsWith("\n")) out.append('\n')
                        out.append('\n')
                    }
                    out.append("```furbymath\n").append(humanized).append("\n```\n\n")
                    atLineStart = true
                }
                i = closeIdx + 2
                continue
            }
        }
        // Inline math: \( ... \)
        if (c == '\\' && i + 1 < n && markdown[i + 1] == '(') {
            val closeIdx = markdown.indexOf("\\)", i + 2)
            val paraEnd = markdown.indexOf("\n\n", i + 2).let { if (it < 0) n else it }
            if (closeIdx in (i + 2)..paraEnd) {
                val humanized = humanizeLatexMath(markdown.substring(i + 2, closeIdx))
                out.append(escapeMarkdownInline(humanized))
                i = closeIdx + 2
                atLineStart = false
                continue
            } else if (closeIdx < 0 && paraEnd == n && n - (i + 2) <= 240) {
                val humanized = humanizeLatexMath(markdown.substring(i + 2, n))
                out.append(escapeMarkdownInline(humanized))
                i = n
                atLineStart = false
                continue
            }
        }
        out.append(c)
        atLineStart = (c == '\n')
        i++
    }
    return out.toString()
}

private fun trimTrailingLinkPunctuation(raw: String): String {
    var end = raw.length
    while (end > 0) {
        val c = raw[end - 1]
        if (c in ".,;:!?") {
            end--
        } else if (
            c == ')' &&
                raw.substring(0, end).count { it == ')' } >
                    raw.substring(0, end).count { it == '(' }
        ) {
            end--
        } else if (
            c == ']' &&
                raw.substring(0, end).count { it == ']' } >
                    raw.substring(0, end).count { it == '[' }
        ) {
            end--
        } else {
            break
        }
    }
    return raw.substring(0, end)
}

/** Native text only: HTML is literal, images are labels, and links never load until tapped. */
internal fun formatMessage(
    markdown: String,
    linkColor: Color = BaseApricot,
    palette: ThemePalette = DarkPalette,
    textBackground: Color = palette.surface,
    onOpenLink: ((String) -> Unit)? = null,
): AnnotatedString {
    val normalized = normalizeLatexMath(markdown)
    val readableLink = readableTextFor(linkColor, textBackground, palette.text)
    val readableQuote = readableTextFor(palette.muted, textBackground, palette.text)
    val linkStyles =
        TextLinkStyles(
            style =
                SpanStyle(
                    color = readableLink,
                    textDecoration = TextDecoration.Underline,
                )
        )
    val output = AnnotatedString.Builder()
    var newlines = 0
    fun append(value: String) {
        output.append(value)
        newlines =
            if (value.all { it == '\n' }) newlines + value.length
            else value.takeLastWhile { it == '\n' }.length
    }
    fun gap(count: Int) {
        if (output.length > 0) repeat((count - newlines).coerceAtLeast(0)) { append("\n") }
    }
    val code =
        SpanStyle(
            fontFamily = FontFamily.Monospace,
            color = palette.text,
            background = if (palette == DarkPalette) Color(0xFF292C2A) else Color(0xFFE4DED3),
            fontSize = 14.sp,
        )
    val mathBlock =
        SpanStyle(
            fontWeight = FontWeight.Medium,
            background = if (palette == DarkPalette) Color(0xFF252826) else Color(0xFFE6E0D5),
            fontSize = 15.sp,
        )
    fun safeLink(value: String) =
        runCatching { URI(value).scheme?.lowercase() in listOf("https", "http", "mailto") }
            .getOrDefault(false)
    fun pushUrl(url: String) {
        val listener =
            onOpenLink?.let { callback ->
                LinkInteractionListener { callback(url) }
            }
        output.pushLink(LinkAnnotation.Url(url, linkStyles, listener))
    }
    fun appendTextWithAutolinks(literal: String) {
        var cursor = 0
        for (match in bareUrlPattern.findAll(literal)) {
            val start = match.range.first
            val candidate = trimTrailingLinkPunctuation(match.value)
            if (candidate.isNotEmpty() && safeLink(candidate)) {
                if (start > cursor) append(literal.substring(cursor, start))
                pushUrl(candidate)
                append(candidate)
                output.pop()
                cursor = start + candidate.length
            }
        }
        if (cursor < literal.length) append(literal.substring(cursor))
    }
    fun render(node: Node, depth: Int = 0, insideLink: Boolean = false) {
        fun children(linkAncestor: Boolean = insideLink) {
            var child = node.firstChild
            while (child != null) {
                render(child, depth, linkAncestor)
                child = child.next
            }
        }
        fun styled(style: SpanStyle, body: () -> Unit) {
            output.pushStyle(style)
            body()
            output.pop()
        }
        when (node) {
            is MarkdownText ->
                if (insideLink) append(node.literal) else appendTextWithAutolinks(node.literal)
            is SoftLineBreak -> append(" ")
            is HardLineBreak -> append("\n")
            is StrongEmphasis -> styled(SpanStyle(fontWeight = FontWeight.Bold)) { children() }
            is Emphasis -> styled(SpanStyle(fontStyle = FontStyle.Italic)) { children() }
            is Code -> styled(code) { append(node.literal) }
            is Heading -> {
                gap(2)
                styled(
                    SpanStyle(
                        fontWeight = FontWeight.Bold,
                        fontSize = if (node.level <= 2) 18.sp else 16.sp,
                    )
                ) {
                    children()
                }
                gap(2)
            }
            is MarkdownParagraph -> {
                children()
                gap(if (node.parent is ListItem) 1 else 2)
            }
            is BulletList,
            is OrderedList -> {
                gap(1)
                var child = node.firstChild
                var index = if (node is OrderedList) node.markerStartNumber ?: 1 else 1
                while (child != null) {
                    append("  ".repeat(depth) + (if (node is OrderedList) "${index++}. " else "• "))
                    var part = child.firstChild
                    while (part != null) {
                        render(part, depth + 1, insideLink)
                        part = part.next
                    }
                    gap(1)
                    child = child.next
                }
                gap(2)
            }
            is BlockQuote -> {
                gap(1)
                append("│ ")
                styled(SpanStyle(color = readableQuote)) { children() }
                gap(2)
            }
            is FencedCodeBlock -> {
                gap(2)
                if (node.info?.trim() == "furbymath") {
                    val mathText = node.literal.trimEnd('\n')
                    styled(mathBlock) { append("  " + mathText.replace("\n", "\n  ") + "  ") }
                } else {
                    styled(code) { append(node.literal) }
                }
                gap(2)
            }
            is IndentedCodeBlock -> {
                gap(2)
                styled(code) { append(node.literal) }
                gap(2)
            }
            is Link -> {
                if (safeLink(node.destination)) {
                    pushUrl(node.destination)
                    children(linkAncestor = true)
                    output.pop()
                } else children(linkAncestor = true)
            }
            is Image -> {
                append("[Image: ")
                children(linkAncestor = true)
                append("]")
            }
            is HtmlInline -> append(node.literal)
            is HtmlBlock -> {
                append(node.literal)
                gap(2)
            }
            is ThematicBreak -> {
                gap(2)
                append("──────")
                gap(2)
            }
            else -> children()
        }
    }
    render(messageParser.parse(normalized))
    val value = output.toAnnotatedString()
    val trimmedLength = value.text.trimEnd().length
    return if (trimmedLength == value.length) value else value.subSequence(0, trimmedLength)
}

@Composable
internal fun MessageBody(text: String, modifier: Modifier = Modifier, selectable: Boolean = true) {
    val linkColor = Apricot
    val palette = LocalPalette.current
    val background = LocalMessageBackground.current ?: palette.surface
    val linkHandler = LocalExternalLinkHandler.current
    val cacheKey =
        remember(text, linkColor, palette, background, linkHandler) {
            FormatCacheKey(text, linkColor, palette, background, linkHandler)
        }
    var lastRendered by remember { mutableStateOf<AnnotatedString?>(null) }
    val syncFormatted =
        remember(cacheKey) {
            FormattedMessageCache.get(cacheKey)
                ?: if (text.length <= 3600 || lastRendered == null) {
                    formatMessage(text, linkColor, palette, background, linkHandler).also {
                        FormattedMessageCache.put(cacheKey, it)
                    }
                } else null
        }
    if (syncFormatted != null && lastRendered !== syncFormatted) {
        lastRendered = syncFormatted
    }
    LaunchedEffect(cacheKey) {
        if (syncFormatted == null) {
            val computed =
                withContext(Dispatchers.Default) {
                    formatMessage(text, linkColor, palette, background, linkHandler)
                }
            FormattedMessageCache.put(cacheKey, computed)
            lastRendered = computed
        }
    }
    val formatted = syncFormatted ?: lastRendered ?: AnnotatedString(text)
    if (selectable)
        SelectionContainer(modifier) { Text(formatted, style = MaterialTheme.typography.bodyLarge) }
    else Text(formatted, modifier, style = MaterialTheme.typography.bodyLarge)
}
