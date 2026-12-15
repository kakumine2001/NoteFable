package com.kakumine.notefable.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.MAX_MESSAGE_NOTES
import com.kakumine.notefable.data.NotePageSummary

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ChatRecentNotes(
    pages: List<NotePageSummary>,
    selected: List<ChatProjectNote>,
    enabled: Boolean,
    onToggle: (ChatProjectNote) -> Unit,
    onOpen: (String) -> Unit,
    onViewAll: () -> Unit,
) {
    val recent = remember(pages) { pages.sortedByDescending { it.updatedAt }.take(4) }
    Column(Modifier.fillMaxWidth().padding(top = 12.dp)) {
        val recentLabel = stringResource(R.string.recently_edited)
        val allPagesLabel = stringResource(R.string.all_notes)
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalArrangement = Arrangement.spacedBy(2.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                recentLabel,
                color = Sm.Muted,
                style = TextStyle(
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    lineBreak = headingLineBreakFor(recentLabel),
                ),
                modifier = Modifier.padding(end = 8.dp),
            )
            Row(
                Modifier
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClick = onViewAll)
                    .padding(horizontal = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    allPagesLabel,
                    color = Sm.Muted,
                    style = TextStyle(
                        fontSize = 13.sp,
                        lineBreak = headingLineBreakFor(allPagesLabel),
                    ),
                    modifier = Modifier.weight(1f, fill = false),
                )
                LucideIcon(Lucide.ChevronRight, 14.dp, Sm.Muted)
            }
        }
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 3.2.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (page in recent) {
                val title = displayPageTitle(page.title, page.kind)
                val attached = selected.any { it.id == page.id }
                val canToggle = enabled && (attached || selected.size < MAX_MESSAGE_NOTES)
                val shape = RoundedCornerShape(14.4.dp)
                val iconShape = RoundedCornerShape(8.dp)
                val openLabel = stringResource(R.string.open_note_title, title)
                val action = stringResource(if (attached) R.string.note_attached else R.string.attach_pages_submit)
                val actionColor = if (attached) Sm.Blue else Sm.Text
                Column(
                    Modifier.width(152.dp)
                        .shadow(1.dp, shape).clip(shape).background(Sm.Surface)
                        .border(1.dp, if (attached) Sm.AccentLine else Sm.Border, shape),
                ) {
                    Column(
                        Modifier.fillMaxWidth()
                            .clickable(role = Role.Button) { onOpen(page.id) }
                            .clearAndSetSemantics { contentDescription = openLabel },
                    ) {
                        Box(Modifier.fillMaxWidth()) {
                            Box(Modifier.fillMaxWidth().height(32.dp)) {
                                NoteCoverBanner(page.cover, page.coverPosition, page.kind, Modifier.fillMaxSize())
                                Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(1.dp).background(Sm.Border))
                            }
                            Box(
                                Modifier.padding(start = 12.dp, top = 16.dp).size(32.dp)
                                    .shadow(2.dp, iconShape, ambientColor = Color(0x120F172A), spotColor = Color(0x120F172A))
                                    .clip(iconShape).background(Sm.Surface).border(1.dp, Sm.Border, iconShape),
                                contentAlignment = Alignment.Center,
                            ) {
                                NoteIcon(page.icon, 16.sp, 17.dp, pageKindColor(page.kind), page.kind)
                            }
                        }
                        Text(
                            title, color = pageTitleColor(page.title), fontSize = 14.sp, lineHeight = 20.sp,
                            fontWeight = FontWeight.SemiBold, minLines = 2, maxLines = 2, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 8.dp),
                        )
                    }
                    Box(Modifier.fillMaxWidth().height(1.dp).background(Sm.Border))
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 48.dp)
                            .alpha(if (canToggle) 1f else .55f)
                            .background(if (attached) Sm.AccentSoft else Color.Transparent)
                            .toggleable(value = attached, enabled = canToggle, role = Role.Checkbox) {
                                onToggle(ChatProjectNote(page.id, page.title, page.icon, page.kind))
                            }
                            .clearAndSetSemantics { contentDescription = "$action $title" }
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        LucideIcon(if (attached) Lucide.Check else Lucide.Paperclip, 14.dp, actionColor)
                        Text(action, color = actionColor, fontSize = 13.sp, fontWeight = FontWeight.Medium,
                            modifier = Modifier.weight(1f, fill = false))
                    }
                }
            }
        }
    }
}
