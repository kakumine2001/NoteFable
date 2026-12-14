package com.kakumine.notefable.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import com.kakumine.notefable.R
import com.kakumine.notefable.data.CharacterState
import com.kakumine.notefable.data.ONBOARDING_STEP_COUNT
import com.kakumine.notefable.data.PageKind
import kotlinx.coroutines.launch

internal val LocalOpenQuickGuide = staticCompositionLocalOf<() -> Unit> { {} }

@Composable
internal fun OnboardingDialog(onDismiss: () -> Unit) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        BackHandler(onBack = onDismiss)
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        val dim = dialogDim()
        LaunchedEffect(window, dim) { window?.setDimAmount(dim) }

        val pager = rememberPagerState(pageCount = { ONBOARDING_STEP_COUNT })
        val current = pager.currentPage
        val last = current == ONBOARDING_STEP_COUNT - 1
        val step = stringResource(R.string.onboarding_step_label, current + 1, ONBOARDING_STEP_COUNT)
        val scope = rememberCoroutineScope()
        fun goTo(page: Int) {
            scope.launch { pager.animateScrollToPage(page) }
        }

        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            // Only the area outside the surface dismisses the guide.
            Box(Modifier.matchParentSize().pointerInput(onDismiss) { detectTapGestures { onDismiss() } })
            Surface(
                modifier = Modifier.statusBarsPadding().navigationBarsPadding().padding(16.dp)
                    .widthIn(max = 460.dp).fillMaxWidth().semantics { paneTitle = step },
                color = Sm.Surface,
                shape = RoundedCornerShape(28.dp),
            ) {
                Column(Modifier.padding(top = 8.dp, bottom = 20.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    FlowRow(
                        Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 22.dp, end = 10.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Text(
                            step, Modifier.align(Alignment.CenterVertically), color = Sm.Muted,
                            fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium,
                        )
                        if (!last) {
                            TextButton(onClick = onDismiss) {
                                Text(stringResource(R.string.onboarding_skip), color = Sm.Muted)
                            }
                        }
                    }
                    HorizontalPager(
                        state = pager,
                        modifier = Modifier.weight(1f, fill = false).fillMaxWidth(),
                        verticalAlignment = Alignment.Top,
                    ) { page -> GuidePage(page) }
                    Row(Modifier.padding(vertical = 18.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        repeat(ONBOARDING_STEP_COUNT) { index ->
                            val active = index == current
                            val width by animateDpAsState(if (active) 20.dp else 6.dp, label = "step")
                            Spacer(Modifier.width(width).height(6.dp).background(if (active) Sm.Ink else Sm.BorderStrong, CircleShape))
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 20.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (current > 0) {
                            TextButton(
                                onClick = { goTo(current - 1) },
                                modifier = Modifier.weight(0.72f),
                                contentPadding = PaddingValues(horizontal = 4.dp, vertical = 8.dp),
                            ) {
                                Text(stringResource(R.string.back), textAlign = TextAlign.Center)
                            }
                        }
                        Button(
                            onClick = { if (last) onDismiss() else goTo(current + 1) },
                            modifier = Modifier.weight(1f).heightIn(min = 48.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        ) {
                            Text(
                                stringResource(if (last) R.string.onboarding_done else R.string.onboarding_continue),
                                fontSize = 16.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun GuidePage(page: Int) {
    val (title, body) = when (page) {
        0 -> R.string.onboarding_step1_title to R.string.onboarding_step1_body
        1 -> R.string.onboarding_step2_title to R.string.onboarding_step2_body
        else -> R.string.onboarding_step3_title to R.string.onboarding_step3_body
    }
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        val stage = RoundedCornerShape(20.dp)
        // The miniature actions illustrate the feature. Only the real controls should be announced.
        Box(
            Modifier.fillMaxWidth().heightIn(min = 200.dp).background(Sm.AccentSoft, stage)
                .border(1.dp, Sm.Border, stage).clearAndSetSemantics {}.padding(16.dp),
            contentAlignment = Alignment.Center,
        ) {
            when (page) {
                0 -> ChatIllustration()
                1 -> WorkspaceIllustration()
                else -> ProposalIllustration()
            }
        }
        DisplayHeading(
            stringResource(title), maxFontSize = 25.sp, minFontSize = 22.sp,
            lineHeightRatio = 1.2f, letterSpacingRatio = -0.025f, fontWeight = FontWeight.Bold,
            color = Sm.Ink, textAlign = TextAlign.Center,
            modifier = Modifier.padding(top = 22.dp, bottom = 10.dp).semantics { heading() },
        )
        Text(stringResource(body), color = Sm.Text, fontSize = 16.sp, lineHeight = 23.sp, textAlign = TextAlign.Center)
    }
}

@Composable
private fun ChatIllustration() {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Mascot(lookDown = false, state = CharacterState.Idle, size = 76.dp)
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            for (icon in listOf(Lucide.Globe, Lucide.Image, Lucide.Paperclip)) {
                Box(
                    Modifier.size(40.dp).background(Sm.Surface, CircleShape).border(1.dp, Sm.Border, CircleShape),
                    contentAlignment = Alignment.Center,
                ) { LucideIcon(icon, 20.dp, Sm.Blue) }
            }
        }
    }
}

@Composable
private fun WorkspaceIllustration() {
    Column(
        Modifier.widthIn(max = 236.dp).fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        for ((kind, label) in listOf(
            PageKind.Note to R.string.notes,
            PageKind.Whiteboard to R.string.ws_section_whiteboards,
            PageKind.Slides to R.string.page_kind_slides,
        )) {
            Row(
                Modifier.fillMaxWidth().background(Sm.Surface, RoundedCornerShape(12.dp)).padding(6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    Modifier.size(26.dp).background(pageKindSoft(kind), RoundedCornerShape(8.dp)),
                    contentAlignment = Alignment.Center,
                ) { LucideIcon(pageKindIcon(kind), 16.dp, pageKindColor(kind)) }
                Text(stringResource(label), color = Sm.Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            }
        }
        GuideBadge(Lucide.FilePlus, R.string.answer_save_to_page, Sm.Ink, Sm.AccentSoft)
    }
}

@Composable
private fun ProposalIllustration() {
    val green = Sm.pick(Color(0xFF15803D), Color(0xFF86EFAC))
    Column(
        Modifier.widthIn(max = 248.dp).fillMaxWidth().background(Sm.Surface, RoundedCornerShape(16.dp)).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            LucideIcon(Lucide.FilePenLine, 22.dp, Sm.Blue)
            Spacer(Modifier.fillMaxWidth(0.58f).height(8.dp).background(Sm.BorderStrong, CircleShape))
        }
        Spacer(Modifier.fillMaxWidth(0.9f).height(6.dp).background(Sm.Border, CircleShape))
        Row(
            Modifier.fillMaxWidth().background(green.copy(alpha = 0.12f), RoundedCornerShape(8.dp)).padding(8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            LucideIcon(Lucide.Plus, 16.dp, green)
            Spacer(Modifier.fillMaxWidth(0.8f).height(6.dp).background(green.copy(alpha = 0.55f), CircleShape))
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            GuideBadge(Lucide.Check, R.string.proposal_apply, Sm.OnInk, Sm.Ink)
            GuideBadge(Lucide.Undo2, R.string.proposal_undo, Sm.Text, Sm.Hover)
        }
    }
}

@Composable
private fun GuideBadge(icon: List<String>, label: Int, tint: Color, background: Color) {
    Row(
        Modifier.background(background, RoundedCornerShape(16.dp)).padding(horizontal = 10.dp, vertical = 5.dp),
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        LucideIcon(icon, 14.dp, tint)
        Text(stringResource(label), color = tint, fontSize = 12.sp, fontWeight = FontWeight.Medium, lineHeight = 16.sp)
    }
}
