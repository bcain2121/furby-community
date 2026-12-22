package app.furby.android

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

@Composable
fun AppearanceEditor(vm: FurbyViewModel, setup: Boolean = false) {
    val agent =
        if (setup)
            vm.companionSetup.record
                ?.agent
                ?.copy(name = vm.companionSetup.name, look = vm.companionSetup.look) ?: return
        else vm.state.profile ?: return
    val context = LocalPlatformContext.current
    val scope = rememberCoroutineScope()
    val draft = remember(agent.id) { vm.appearanceDraftFile(agent.id) }
    var baseRevision by rememberSaveable(agent.id) { mutableIntStateOf(agent.revision) }
    var shape by rememberSaveable(agent.id) { mutableStateOf(agent.look.shape) }
    var color by rememberSaveable(agent.id) { mutableStateOf(agent.look.color) }
    var face by rememberSaveable(agent.id) { mutableStateOf(agent.look.face) }
    var glasses by rememberSaveable(agent.id) { mutableStateOf(agent.look.glasses) }
    val catalog = remember(context) { CharacterCatalog.load(context) }
    val produceEnabled = "produce-appearance-v1" in vm.state.features
    var mode by
        rememberSaveable(agent.id) {
            mutableStateOf(if (draft.exists()) "image" else agent.look.mode)
        }
    var horizontal by rememberSaveable(agent.id) { mutableFloatStateOf(0.5f) }
    var vertical by rememberSaveable(agent.id) { mutableFloatStateOf(0.5f) }
    var zoom by rememberSaveable(agent.id) { mutableFloatStateOf(1f) }
    var editedImage by rememberSaveable(agent.id) { mutableStateOf(draft.exists()) }
    var source by remember(agent.id) { mutableStateOf<PlatformBitmap?>(null) }
    var sourceVersion by rememberSaveable(agent.id) { mutableIntStateOf(0) }
    var preview by rememberSaveable(agent.id) { mutableStateOf(false) }
    var uploadedImageId by rememberSaveable(agent.id) { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var discard by remember { mutableStateOf(false) }
    val crop = ImageCrop(horizontal, vertical, zoom)
    val uploadKey =
        rememberSaveable(agent.id, sourceVersion, horizontal, vertical, zoom) {
            UUID.randomUUID().toString()
        }
    val character = Look(shape, color, face, glasses = glasses)
    val imageLook = character.copy(mode = "image", imageId = uploadedImageId ?: agent.look.imageId)
    val selected = if (mode == "image") imageLook else character
    val changed =
        editedImage ||
            mode != agent.look.mode ||
            shape != agent.look.shape ||
            color != agent.look.color ||
            face != agent.look.face ||
            glasses != agent.look.glasses
    val leave = {
        if (preview) preview = false
        else if (changed) discard = true
        else {
            draft.delete()
            vm.back()
        }
    }
    PlatformBackHandler(onBack = leave)
    LaunchedEffect(agent.id) {
        try {
            if (draft.exists()) source = withContext(Dispatchers.IO) { decodeImageFile(draft) }
            else if (agent.look.mode == "image" && agent.look.imageId != null) {
                busy = true
                val savedCrop = vm.appearanceCrop(agent.look.imageId)
                source = vm.avatarImages.bitmap(agent.look.imageId, true)
                horizontal = savedCrop.horizontal
                vertical = savedCrop.vertical
                zoom = savedCrop.zoom
            }
        } catch (e: Exception) {
            error = e.message
        } finally {
            busy = false
        }
    }
    val cropped by
        produceState<PlatformBitmap?>(null, source, horizontal, vertical, zoom) {
            value = source?.let { withContext(Dispatchers.Default) { cropImage(it, crop) } }
        }
    val picker = rememberPhotoPicker { uri ->
        if (uri != null)
            scope.launch {
                busy = true
                error = null
                try {
                    val bitmap = decodeOwnerImage(context, uri)
                    withContext(Dispatchers.IO) { draft.writeBytes(pngBytes(bitmap)) }
                    source = bitmap
                    sourceVersion++
                    horizontal = 0.5f
                    vertical = 0.5f
                    zoom = 1f
                    editedImage = true
                    uploadedImageId = null
                    preview = false
                    mode = "image"
                } catch (e: Exception) {
                    error = e.message
                } finally {
                    busy = false
                }
            }
    }
    fun changeCrop(next: ImageCrop) {
        horizontal = next.horizontal.coerceIn(0f, 1f)
        vertical = next.vertical.coerceIn(0f, 1f)
        zoom = next.zoom.coerceIn(1f, 4f)
        editedImage = true
        uploadedImageId = null
    }
    Column(
        Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = leave, enabled = !busy) { Text("←") }
            Text(
                if (preview) "Preview appearance" else agent.name + "’s look",
                style = MaterialTheme.typography.titleMedium,
            )
        }
        Text("Preview · not saved", style = MaterialTheme.typography.bodySmall, color = Stone)
        if (agent.role == "companion")
            Text(
                "Built-in characters also update the app icon’s shape, color and sunglasses. The app icon uses one consistent face.",
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot)
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (agent.revision != baseRevision) {
            Text(
                "This profile changed elsewhere. Your draft is kept. Review it before applying to the latest profile.",
                color = Stone,
            )
            TextButton(onClick = { baseRevision = agent.revision }) {
                Text("Keep this look on the latest profile")
            }
        }
        if (preview) {
            Column(
                Modifier.weight(1f).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                for (label in listOf("Chat header", "Identity list", "Work attribution")) {
                    Text(label, color = Stone)
                    Row(
                        Modifier.fillMaxWidth()
                            .background(Graphite, RoundedCornerShape(22.dp))
                            .padding(18.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Avatar(selected, 52.dp)
                        Spacer(Modifier.width(14.dp))
                        Column {
                            Text(agent.name, style = MaterialTheme.typography.titleMedium)
                            Text(
                                if (agent.role == "companion") "Main Companion" else "Minion",
                                color = Stone,
                            )
                        }
                    }
                }
                Text(
                    if (setup)
                        "Continue on the setup screen to save this look with your Companion’s name."
                    else "Only the appearance changes. History, memory and access stay the same.",
                    color = Stone,
                )
            }
            Button(
                onClick = {
                    if (setup) {
                        if (vm.companionSetup.chooseLook(selected)) {
                            draft.delete()
                            vm.back()
                        }
                    } else
                        vm.saveAgent(
                            agent.copy(revision = baseRevision),
                            JSONObject().put("appearance", selected.json(produceEnabled)),
                            onSaved = { draft.delete() },
                        )
                },
                enabled =
                    !busy &&
                        !vm.state.busy &&
                        (!setup || vm.companionSetup.editable) &&
                        agent.revision == baseRevision &&
                        (mode == "character" || selected.imageId != null),
                modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
            ) {
                Text(if (setup) "Use this look" else "Apply appearance")
            }
            TextButton(onClick = { preview = false }) { Text("Back to editing") }
        } else {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                FilterChip(
                    mode == "character",
                    { mode = "character" },
                    label = { Text("Character") },
                )
                FilterChip(mode == "image", { mode = "image" }, label = { Text("Image") })
            }
            Box(Modifier.weight(1f).fillMaxWidth()) {
                if (mode == "character") {
                    CharacterChooser(character, catalog, produceEnabled) { look ->
                        shape = look.shape
                        color = look.color
                        face = look.face
                        glasses = look.glasses
                    }
                } else {
                    Column(
                        Modifier.fillMaxSize().verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        cropped?.let { bitmap ->
                            Box(
                                Modifier.fillMaxWidth()
                                    .aspectRatio(1f)
                                    .clip(RoundedCornerShape(24.dp))
                                    .pointerInput(source) {
                                        detectTransformGestures { _, pan, scale, _ ->
                                            changeCrop(
                                                ImageCrop(
                                                    horizontal - pan.x / size.width,
                                                    vertical - pan.y / size.height,
                                                    zoom * scale,
                                                )
                                            )
                                        }
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Image(
                                    bitmap.asImageBitmap(),
                                    "Crop preview",
                                    Modifier.fillMaxSize(),
                                    contentScale = ContentScale.Crop,
                                )
                                Box(
                                    Modifier.fillMaxSize()
                                        .padding(12.dp)
                                        .border(2.dp, Ivory, CircleShape)
                                )
                            }
                            Text(
                                "Move and pinch to crop, or use these controls.",
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                            Text("Zoom")
                            Slider(
                                zoom,
                                { changeCrop(crop.copy(zoom = it)) },
                                valueRange = 1f..4f,
                                modifier = Modifier.semantics { contentDescription = "Crop zoom" },
                            )
                            Text("Horizontal position")
                            Slider(
                                horizontal,
                                { changeCrop(crop.copy(horizontal = it)) },
                                modifier =
                                    Modifier.semantics {
                                        contentDescription = "Crop horizontal position"
                                    },
                            )
                            Text("Vertical position")
                            Slider(
                                vertical,
                                { changeCrop(crop.copy(vertical = it)) },
                                modifier =
                                    Modifier.semantics {
                                        contentDescription = "Crop vertical position"
                                    },
                            )
                        }
                            ?: Avatar(
                                agent.look,
                                120.dp,
                                Modifier.align(Alignment.CenterHorizontally),
                            )
                        Row {
                            TextButton(onClick = { picker.launch() }, enabled = !busy) {
                                Text("Choose image")
                            }
                            TextButton(
                                onClick = { changeCrop(ImageCrop()) },
                                enabled = source != null && !busy,
                            ) {
                                Text("Reset crop")
                            }
                        }
                        Text(
                            "Shown as " +
                                agent.name +
                                "’s avatar across Furby. Images upload to your server for preview; " +
                                (if (setup) "Continue in setup saves the look."
                                else "Apply saves the look."),
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
            Button(
                onClick = {
                    if (mode == "character") preview = true
                    else if (!editedImage && agent.look.imageId != null) preview = true
                    else if (source != null)
                        scope.launch {
                            busy = true
                            error = null
                            try {
                                val bytes = withContext(Dispatchers.IO) { pngBytes(source!!) }
                                uploadedImageId =
                                    vm.uploadAppearance(agent, bytes, uploadKey, crop).imageId
                                preview = true
                            } catch (e: Exception) {
                                error = e.message
                            } finally {
                                busy = false
                            }
                        }
                },
                enabled =
                    !busy && (mode == "character" || source != null || agent.look.imageId != null),
                modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
            ) {
                Text("Preview everywhere")
            }
        }
    }
    if (discard)
        AlertDialog(
            onDismissRequest = { discard = false },
            title = { Text("Discard appearance changes?") },
            text = { Text("Your saved look will stay the same.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        draft.delete()
                        vm.back()
                    }
                ) {
                    Text("Discard")
                }
            },
            dismissButton = { TextButton(onClick = { discard = false }) { Text("Keep editing") } },
        )
}
