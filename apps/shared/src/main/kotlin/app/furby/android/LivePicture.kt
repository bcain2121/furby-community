package app.furby.android

import androidx.compose.ui.graphics.ImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private fun valid(value: Boolean) {
    if (!value) throw BrowserHandoffWireError()
}

// A decoder can silently fill missing rows even with partial images disabled. Walk the
// baseline Huffman codes, not the coefficient values, before trusting a picture for input.
// Only the trial encoder profile: Y/Cb/Cr, one interleaved scan, no restarts or metadata
// that could change orientation. Bounded by the packet size and 1200 x 800 dimensions.
internal fun checkLiveJpeg(bytes: ByteArray) {
    valid(bytes.size in 12..524288)
    LiveJpeg(bytes).check()
}

private class LiveJpeg(private val data: ByteArray) {
    private val eoi = data.size - 2
    private var pos = 2
    private val dc = arrayOfNulls<Codes>(2)
    private val ac = arrayOfNulls<Codes>(2)
    private val quant = BooleanArray(2)
    private var sampling = 0
    private var bits = 0
    private var remaining = 0

    private fun byte(at: Int) = data[at].toInt() and 255
    private fun word(at: Int) = byte(at) * 256 + byte(at + 1)

    fun check() {
        valid(word(0) == 0xffd8 && word(eoi) == 0xffd9)
        while (pos + 4 <= eoi) {
            val marker = word(pos)
            val size = word(pos + 2)
            val end = pos + 2 + size
            valid(size >= 2 && end <= eoi)
            pos += 4
            when (marker) {
                0xffe0, 0xfffe -> pos = end
                0xffdb -> {
                    valid(pos < end)
                    while (pos < end) {
                        valid(pos + 65 <= end)
                        val id = byte(pos++)
                        valid(id in 0..1 && !quant[id])
                        quant[id] = true
                        repeat(64) { valid(byte(pos++) != 0) }
                    }
                }
                0xffc0 -> {
                    valid(sampling == 0 && size == 17 && byte(pos) == 8)
                    valid(word(pos + 1) == 800 && word(pos + 3) == 1200 && byte(pos + 5) == 3)
                    sampling = byte(pos + 7)
                    valid(sampling == 0x11 || sampling == 0x21 || sampling == 0x22)
                    valid(byte(pos + 6) == 1 && byte(pos + 8) == 0)
                    valid(word(pos + 9) == 0x0211 && byte(pos + 11) == 1)
                    valid(word(pos + 12) == 0x0311 && byte(pos + 14) == 1)
                    pos = end
                }
                0xffc4 -> {
                    valid(pos < end)
                    while (pos < end) {
                        valid(pos + 17 <= end)
                        val selector = byte(pos++)
                        val tables = if (selector < 16) dc else ac
                        val id = selector and 15
                        valid(selector < 32 && id < 2 && tables[id] == null)
                        tables[id] = Codes(end, tables === dc)
                    }
                }
                0xffda -> {
                    valid(size == 12 && sampling != 0 && quant.all { it })
                    valid(byte(pos) == 3 && word(pos + 1) == 0x0100)
                    valid(word(pos + 3) == 0x0211 && word(pos + 5) == 0x0311)
                    valid(word(pos + 7) == 63 && byte(pos + 9) == 0)
                    pos = end
                    val yBlocks = (sampling shr 4) * (sampling and 15)
                    // Each supported MCU size divides the fixed frame dimensions exactly.
                    repeat(150 * 100 / yBlocks) {
                        repeat(yBlocks) { block(0) }
                        repeat(2) { block(1) }
                    }
                    // Only byte alignment with all-one fill bits may precede EOI.
                    val mask = (1 shl remaining) - 1
                    valid(pos == eoi && (bits and mask) == mask)
                    return
                }
                else -> throw BrowserHandoffWireError()
            }
            valid(pos == end)
        }
        throw BrowserHandoffWireError()
    }

    private fun take(count: Int): Int {
        while (remaining < count) {
            valid(pos < eoi)
            val next = byte(pos++)
            if (next == 255) valid(pos < eoi && byte(pos++) == 0)
            bits = (bits shl 8) or next
            remaining += 8
        }
        remaining -= count
        return (bits ushr remaining) and ((1 shl count) - 1)
    }

    // Canonical codes by length. Leave the all-ones code unused (JPEG fill).
    private inner class Codes(end: Int, isDc: Boolean) {
        private val limit = IntArray(16)
        private val offset = IntArray(16)

        init {
            val symbols = pos + 16
            var first = 0
            var index = symbols
            for (i in 0..15) {
                val count = byte(pos++)
                offset[i] = index - first
                limit[i] = first + count
                valid(limit[i] < (2 shl i))
                first = limit[i] shl 1
                index += count
            }
            valid(index <= end && index - symbols in 1..256)
            while (pos < index) {
                val value = byte(pos++)
                if (isDc) valid(value <= 11)
                else valid(value == 0 || value == 0xf0 || (value and 15) in 1..10)
            }
        }

        fun read(): Int {
            var code = 0
            for (i in 0..15) {
                code = (code shl 1) or take(1)
                if (code < limit[i]) return byte(offset[i] + code)
            }
            throw BrowserHandoffWireError()
        }
    }

    private fun block(id: Int) {
        take(dc[id]?.read() ?: throw BrowserHandoffWireError())
        val table = ac[id] ?: throw BrowserHandoffWireError()
        var index = 1
        while (index < 64) {
            val symbol = table.read()
            if (symbol == 0) return
            index += (symbol shr 4) + 1 // Includes ZRL: sixteen zeros, no amplitude bits.
            valid(index <= 64)
            take(symbol and 15)
        }
    }
}

internal suspend fun decodeLivePicture(bytes: ByteArray): ImageBitmap = withContext(Dispatchers.Default) {
    checkLiveJpeg(bytes)
    val image = try {
        decodeLiveBitmap(bytes).asImageBitmap()
    } catch (_: Exception) {
        throw BrowserHandoffWireError()
    }
    if (image.width != 1200 || image.height != 800) throw BrowserHandoffWireError()
    image
}
