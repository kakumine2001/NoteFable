package com.kakumine.notefable.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.MAX_PROJECT_DESCRIPTION
import kotlinx.coroutines.launch

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ProjectEditorDialog(
    project: ChatProjectSummary? = null,
    onClose: () -> Unit,
    onSave: suspend (name: String, description: String?, icon: String, color: String) -> SidebarError?,
) {
    val isEdit = project != null
    var name by remember(project?.id) { mutableStateOf(project?.name ?: "") }
    var description by remember(project?.id) { mutableStateOf(project?.description ?: "") }
    var icon by remember(project?.id) { mutableStateOf(project?.icon?.takeIf { it in PROJECT_ICON_KEYS } ?: "folder") }
    var color by remember(project?.id) { mutableStateOf(project?.color?.takeIf { it in PROJECT_COLOR_KEYS } ?: "blue") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<SidebarError?>(null) }
    val scope = rememberCoroutineScope()

    fun submit() {
        val trimmed = name.trim()
        if (busy || trimmed.isEmpty()) return
        busy = true
        error = null
        scope.launch {
            val result = onSave(trimmed, description.trim().ifEmpty { null }, icon, color)
            busy = false
            if (result == null) onClose() else error = result
        }
    }

    Dialog(
        onDismissRequest = { if (!busy) onClose() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        LaunchedEffect(window, Sm.isDark) { window?.setDimAmount(dialogDim()) }

        Column(
            Modifier
                .padding(horizontal = 19.dp)
                .widthIn(max = 448.dp)
                .fillMaxWidth()
                .heightIn(max = (LocalConfiguration.current.screenHeightDp - 48).coerceAtLeast(240).dp)
                .shadow(16.dp, RoundedCornerShape(14.dp))
                .border(1.dp, Sm.Ring, RoundedCornerShape(14.dp))
                .clip(RoundedCornerShape(14.dp))
                .background(Sm.Surface)
                .verticalScroll(rememberScrollState())
                .padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                ProjectBadge(icon = icon, color = color, size = ProjectBadgeSize.Md)
                Text(
                    stringResource(if (isEdit) R.string.sb_edit_project else R.string.new_project),
                    color = Sm.Ink,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(stringResource(R.string.project_name), color = Sm.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                EditorTextInput(
                    value = name,
                    onValueChange = { name = it.take(60) },
                    placeholder = stringResource(R.string.sb_project_name_placeholder),
                    enabled = !busy,
                    singleLine = true,
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(R.string.sb_description_optional), color = Sm.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    Text("${description.length}/$MAX_PROJECT_DESCRIPTION", color = Sm.Faint, fontSize = 11.5.sp)
                }
                EditorTextInput(
                    value = description,
                    onValueChange = { description = it.take(MAX_PROJECT_DESCRIPTION) },
                    placeholder = stringResource(R.string.sb_description_placeholder),
                    enabled = !busy,
                    singleLine = false,
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.sb_color), color = Sm.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    PROJECT_COLOR_KEYS.forEach { key ->
                        val active = key == color
                        val swatch = projectColorForeground(key)
                        Box(
                            Modifier
                                .size(30.dp)
                                .clip(CircleShape)
                                .then(if (active) Modifier.border(2.dp, swatch, CircleShape).padding(3.dp) else Modifier)
                                .clip(CircleShape)
                                .background(swatch)
                                .clickable(enabled = !busy) { color = key }
                                .semantics {
                                    role = Role.RadioButton
                                    selected = active
                                    contentDescription = key
                                },
                        )
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.sb_icon), color = Sm.Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    PROJECT_ICON_KEYS.forEach { key ->
                        val active = key == icon
                        val fg = if (active) projectColorForeground(color) else Sm.Muted
                        val bg = if (active) projectColorBackground(color) else Sm.Sidebar
                        Box(
                            Modifier
                                .size(42.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(bg)
                                .border(1.dp, if (active) fg.copy(alpha = 0.45f) else Sm.Border, RoundedCornerShape(10.dp))
                                .clickable(enabled = !busy) { icon = key }
                                .semantics {
                                    role = Role.RadioButton
                                    selected = active
                                    contentDescription = key
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            LucideIcon(projectIconPaths(key), 18.dp, fg, strokeWidth = 1.9f)
                        }
                    }
                }
            }

            error?.let {
                Text(sidebarErrorText(it), color = Sm.Danger, fontSize = 13.5.sp, lineHeight = 19.sp)
            }

            Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.End) {
                NotionButton(stringResource(R.string.cancel), enabled = !busy, onClick = onClose)
                Spacer(Modifier.width(8.dp))
                NotionButton(
                    text = if (busy) stringResource(R.string.sb_saving)
                    else stringResource(if (isEdit) R.string.save else R.string.create),
                    primary = true,
                    enabled = !busy && name.trim().isNotEmpty(),
                    onClick = ::submit,
                )
            }
        }
    }
}

@Composable
private fun EditorTextInput(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    enabled: Boolean,
    singleLine: Boolean,
) {
    val shape = RoundedCornerShape(10.dp)
    Box(
        Modifier
            .fillMaxWidth()
            .heightIn(min = if (singleLine) 42.dp else 68.dp)
            .clip(shape)
            .background(Sm.Sidebar)
            .border(1.dp, Sm.Border, shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        contentAlignment = if (singleLine) Alignment.CenterStart else Alignment.TopStart,
    ) {
        if (value.isEmpty()) {
            Text(placeholder, color = Sm.Faint, fontSize = 14.5.sp, lineHeight = 20.sp)
        }
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            enabled = enabled,
            singleLine = singleLine,
            textStyle = TextStyle(color = Sm.Ink, fontSize = 14.5.sp, lineHeight = 20.sp),
            cursorBrush = SolidColor(Sm.Blue),
            keyboardOptions = KeyboardOptions(imeAction = if (singleLine) ImeAction.Next else ImeAction.Default),
            modifier = Modifier.fillMaxWidth(),
        )
    }
}
