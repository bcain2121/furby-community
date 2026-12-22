package app.furby.android

import java.io.File
import java.io.StringReader
import java.util.zip.ZipInputStream
import javax.xml.parsers.SAXParserFactory
import org.xml.sax.Attributes
import org.xml.sax.InputSource
import org.xml.sax.helpers.DefaultHandler

/** Bounded readable DOCX/ODT text; no macros, external entities or office process. */
internal fun officeDocumentText(file: File, name: String): String {
    val member = if (name.endsWith(".odt", true)) "content.xml" else "word/document.xml"
    var xml: String? = null
    var expanded = 0L
    var entries = 0
    ZipInputStream(file.inputStream()).use { zip ->
        while (true) {
            val entry = zip.nextEntry ?: break
            require(++entries <= 2048) { "This document has too many components" }
            val output = if (entry.name == member) java.io.ByteArrayOutputStream() else null
            val block = ByteArray(8192)
            while (true) {
                val count = zip.read(block)
                if (count < 0) break
                expanded += count
                require(expanded <= 8L * 1024 * 1024) {
                    "Document contents exceed the preview limit"
                }
                output?.write(block, 0, count)
            }
            if (output != null) {
                xml = output.toString("UTF-8")
                break
            }
        }
    }
    val source = requireNotNull(xml) { "This document has no readable text body" }
    require(!source.contains("<!DOCTYPE", true) && !source.contains("<!ENTITY", true)) {
        "External document declarations are not supported"
    }
    val factory = SAXParserFactory.newInstance().apply { isNamespaceAware = true }
    for (feature in
        listOf(
            "http://xml.org/sax/features/external-general-entities",
            "http://xml.org/sax/features/external-parameter-entities",
            "http://apache.org/xml/features/nonvalidating/load-external-dtd",
        )) runCatching { factory.setFeature(feature, false) }
    val result = StringBuilder()
    var inText = 0
    var depth = 0
    factory
        .newSAXParser()
        .parse(
            InputSource(StringReader(source)),
            object : DefaultHandler() {
                override fun resolveEntity(publicId: String?, systemId: String?) =
                    InputSource(StringReader(""))

                override fun startElement(
                    uri: String,
                    localName: String,
                    qName: String,
                    attributes: Attributes,
                ) {
                    require(++depth <= 100) { "Document nesting exceeds the preview limit" }
                    if (localName == "t" || uri == "urn:oasis:names:tc:opendocument:xmlns:text:1.0")
                        inText++
                    if (localName in setOf("tab", "s")) result.append(' ')
                    if (localName in setOf("br", "line-break")) result.append('\n')
                }

                override fun characters(ch: CharArray, start: Int, length: Int) {
                    if (inText > 0) {
                        require(result.length + length <= 500_000) {
                            "Document text exceeds the preview limit"
                        }
                        result.append(ch, start, length)
                    }
                }

                override fun endElement(uri: String, localName: String, qName: String) {
                    if (localName == "t" || uri == "urn:oasis:names:tc:opendocument:xmlns:text:1.0")
                        inText--
                    if (localName in setOf("p", "h", "tr", "table-row")) result.append('\n')
                    if (localName in setOf("tc", "table-cell")) result.append('\t')
                    depth--
                }
            },
        )
    return result.toString().trim().ifEmpty {
        "This document contains no text. Embedded objects and layout are not shown in this text preview."
    }
}
